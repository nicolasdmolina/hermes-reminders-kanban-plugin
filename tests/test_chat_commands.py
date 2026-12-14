"""Slash commands typed in a task popup's box (task chat parity, ticket 08), against the stand-in
Hermes: the drawer's list comes from Hermes' own command list for the task's chat, one table says
what each command does in the popup, and nothing typed after a slash runs or is sent unless that
table says so. Every request names the chat the popup showed, and acts only while the task is
still bound to it."""

import sys
import types

import pytest
import test_execution
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import result_in_chat
from test_typed import KEY, OTHER, admission, observed, popup, refused, working

from reminders_kanban.api import chat_commands as route
from reminders_kanban.api import chat_messages
from reminders_kanban.execution import board, chat_commands, typed
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.links import Links

world = test_execution.world
admission = admission  # the fixture, used by name


@pytest.fixture
def reader(monkeypatch):
    """Hermes' own reader of a skill's expansion (``describe_skill_invocation``), as Hermes
    expands a skill sent from Desktop (``[SKILL: name]`` and the words)."""
    turns = types.ModuleType("session_rules.turns")

    def describe(content, separator=" — "):
        if not isinstance(content, str) or not content.startswith("[SKILL: "):
            return None
        name = content[len("[SKILL: "):content.index("]")]
        words = content.rpartition("invocation: ")[2] if "invocation: " in content else ""
        return f"/{name}{separator}{words}" if words else f"/{name}"

    turns.describe_skill_invocation = describe
    monkeypatch.setitem(sys.modules, "session_rules", types.ModuleType("session_rules"))
    monkeypatch.setitem(sys.modules, "session_rules.turns", turns)


def bound(admission, task):
    """The chat the popup's read shows for the task: its conversation id."""
    with admission.reading() as conn:
        row = board.get_task(conn, task)
    return row.conversation_id or row.session_id


def ran(admission, task, text, key=KEY, chat=None):
    return chat_commands.run(admission, task, key=key, text=text,
                             chat=chat or bound(admission, task))


def menu(admission, task, chat=None):
    return chat_commands.menu(admission, task, chat or bound(admission, task))


def failed(call):
    """Hermes' words for a call it refused."""
    with pytest.raises(typed.Refused) as refusal:
        call()
    assert refusal.value.reason == "failed"
    return refusal.value.message


def quick(world, *names):
    """Quick commands in the profile's config, as Hermes lists them (``User commands``): each
    takes its lowercased name in ``canon`` over a built-in alias of that name
    (``_Catalog.add``)."""
    pairs = [[f"/{name}", f"exec: echo {name}"] for name in names]
    world.chats.catalog["categories"].append({"name": "User commands", "pairs": pairs})
    world.chats.catalog["pairs"] += pairs
    world.chats.catalog["canon"].update({f"/{name}".lower(): f"/{name}" for name in names})


def renames(world, task):
    return [record for run in board.list_runs(world.conn, task)
            for record in (run.metadata or {}).get("renames") or ()]


# -- The drawer's list -------------------------------------------------------------------------


def test_the_drawer_lists_the_popups_commands_in_hermes_order_and_the_chats_skills(
        world, admission):
    task, _, chat_id = working(world)
    listed = menu(admission, task)
    assert [(c["name"], c["run"], c["takes"], c["aliases"]) for c in listed["commands"]] == [
        ("title", "title", True, []), ("stop", "stop", False, []),
        ("queue", "queue", True, ["q"]), ("steer", "steer", True, ["s"]),
        ("status", "output", False, []), ("context", "output", False, ["ctx"]),
        ("usage", "output", False, []), ("help", "help", False, [])]
    about = {c["name"]: c["about"] for c in listed["commands"]}
    assert about["title"] == "Set a title for the current session"  # Hermes' words, no usage
    assert about["context"].startswith("Show detailed context window view")
    assert about["queue"] == "Queue a prompt for the next turn"  # the popup takes words only
    # Under the category Hermes lists each in, as its own drawer groups them.
    assert {c["name"]: c["category"] for c in listed["commands"]} == {
        "title": "Session", "stop": "Session", "queue": "Session", "steer": "Session",
        "status": "Info", "context": "Info", "usage": "Info", "help": "Info"}
    # Most used first, as Hermes ranks them: listed to find, and run in Hermes.
    assert [(s["name"], s["usage"]) for s in listed["skills"]] == [("tidy", 5), ("plan", 2)]
    assert listed["warning"] is None
    # Every name Hermes knows for the chat, listed here or not, so the drawer never takes
    # another row for one typed whole (/model is not /model-audit).
    assert {"new", "branch", "fork", "model", "reasoning", "compress", "q", "plan", "tidy",
            "export"} <= set(listed["known"])
    # Read for the chat's newest segment, never by attaching it: nothing runs.
    assert world.chats.commanded == [] and world.chats.catalogs == [chat_id]


def test_the_list_is_read_for_the_newest_segment_of_a_compressed_chat(world, admission):
    task, _, chat_id = working(world)
    world.chats.compress(chat_id, "local-seg-2")
    assert menu(admission, task)["commands"]  # still the task's chat
    assert ran(admission, task, "/status")["text"] == "/status for local-seg-2"
    assert world.chats.catalogs == ["local-seg-2", "local-seg-2"]


def test_a_name_a_quick_or_plugin_command_takes_in_any_case_is_not_offered(world, admission):
    """Hermes matches a typed name whatever its case, and ``_`` for ``-``: every name and alias
    of a command is checked the way Hermes would match it."""
    task, _, _ = working(world)
    quick(world, "STATUS", "Tidy", "Q")
    world.chats.catalog["plugin_commands"] = {"PLAN": "A plugin's plan", "Ti_tle": "A title"}
    listed = menu(admission, task)
    names = [c["name"] for c in listed["commands"]]
    assert "status" not in names and "queue" not in names  # /q is a quick command too
    assert listed["skills"] == []
    assert {"status", "q", "ti-tle", "plan"} <= set(listed["known"])


def test_a_quick_command_that_takes_a_built_in_alias_takes_its_command_out_too(world, admission):
    """Hermes lists a quick command ``/Q`` over ``/queue``'s alias ``q`` (``canon["/q"]`` is
    ``/Q`` then), so its list no longer says ``q`` is ``/queue``'s: the popup knows Hermes' own
    aliases, and every spelling of ``/queue`` stays in Hermes."""
    task, _, chat_id = working(world)
    quick(world, "Q")
    assert world.chats.catalog["canon"]["/q"] == "/Q"
    names = [c["name"] for c in menu(admission, task)["commands"]]
    assert "queue" not in names and "steer" in names
    for text in ("/queue then blue", "/QUEUE", "/q then blue"):
        assert ran(admission, task, text)["kind"] == "hermes", text
    quick(world, "S")
    assert "steer" not in [c["name"] for c in menu(admission, task)["commands"]]
    assert ran(admission, task, "/steer now")["kind"] == "hermes"
    quick(world, "Ctx")
    assert ran(admission, task, "/context")["kind"] == "hermes"
    assert world.chats.commanded == [] and popup(world, chat_id) == []


@pytest.mark.parametrize("failure", [
    {"warning": "quick_commands discovery unavailable: bad yaml"},
    {"warning": "plugin command discovery unavailable: boom", "plugin_discovery_error": "boom"},
    {"warning": "skill discovery unavailable: boom"},
])
def test_when_hermes_could_not_list_every_command_nothing_is_offered(world, admission, failure):
    """A quick or plugin command Hermes could not list may take any name: every command stays
    in Hermes."""
    task, _, _ = working(world)
    world.chats.catalog.update(failure)
    listed = menu(admission, task)
    assert listed["commands"] == [] and listed["skills"] == []
    assert listed["warning"] == failure["warning"]
    assert ran(admission, task, "/stop") == {"status": "ran", "kind": "hermes",
                                             "command": "/stop"}
    assert world.chats.commanded == []


# -- Hermes' answers ---------------------------------------------------------------------------


def test_status_context_and_usage_are_hermes_answer_for_the_tasks_chat(world, admission):
    task, _, chat_id = working(world)
    assert ran(admission, task, "/status") == {
        "status": "ran", "kind": "output", "command": "/status",
        "text": f"/status for {chat_id}"}
    assert ran(admission, task, "/CTX ")["command"] == "/context"  # Hermes' alias, any case
    assert ran(admission, task, "/usage")["kind"] == "output"
    assert world.chats.commanded == [(chat_id, "slash.exec", {"command": "/status"}),
                                     (chat_id, "slash.exec", {"command": "/context"}),
                                     (chat_id, "slash.exec", {"command": "/usage"})]
    assert popup(world, chat_id) == []  # nothing was sent as a message


def test_an_answer_with_words_after_it_stays_in_hermes(world, admission):
    """``/usage reset`` redeems a limit and ``/context all`` is another view: the popup runs
    only the bare command."""
    task, _, _ = working(world)
    assert ran(admission, task, "/usage reset") == {
        "status": "ran", "kind": "hermes", "command": "/usage"}
    assert ran(admission, task, "/context all")["kind"] == "hermes"
    assert world.chats.commanded == []


def test_an_answer_a_quick_or_plugin_command_would_give_stays_in_hermes(world, admission):
    task, _, _ = working(world)
    quick(world, "Status")
    world.chats.catalog["plugin_commands"] = {"CTX": "A plugin's context"}
    assert ran(admission, task, "/status")["kind"] == "hermes"
    assert ran(admission, task, "/context")["kind"] == "hermes"  # its alias is the plugin's
    world.chats.catalog["commands"]["/usage"] = {"slash_exec": False}  # Hermes would not run it
    assert ran(admission, task, "/usage")["kind"] == "hermes"
    assert world.chats.commanded == []


# -- /title ------------------------------------------------------------------------------------


def test_title_renames_the_tasks_chat_as_desktop_does_and_bare_is_hermes_answer(world, admission):
    """``/title words`` is Desktop's rename (``session.mutate``, operation ``rename``), fenced on
    the chat's revision under a request id kept on the task's run before it goes out. Bare
    ``/title`` is Hermes' own answer, like ``/status``."""
    task, run_id, chat_id = working(world)
    revision = world.chats.chats[chat_id]["revision"]
    assert ran(admission, task, "/title  Blue shed ") == {
        "status": "ran", "kind": "output", "command": "/title",
        "text": "Session title set: Blue shed"}
    assert world.chats.chats[chat_id]["title"] == "Blue shed"
    [(target, method, params)] = world.chats.commanded
    assert (target, method) == (chat_id, "session.mutate")
    [record] = renames(world, task)
    assert params == {"operation": "rename", "payload": {"title": "Blue shed"},
                      "request_id": record["request"], "expected_revision": revision}
    assert record["key"] == KEY and record["session"] == chat_id
    assert record["revision"] == revision and not record.get("refused")
    world.chats.commanded.clear()
    assert ran(admission, task, "/title", key=OTHER)["text"] == f"/title for {chat_id}"
    assert world.chats.commanded == [(chat_id, "slash.exec", {"command": "/title"})]


def test_title_with_words_stays_in_hermes_where_another_command_takes_the_name(world, admission):
    task, _, chat_id = working(world)
    quick(world, "TITLE")
    assert ran(admission, task, "/title Blue") == {"status": "ran", "kind": "hermes",
                                                   "command": "/title"}
    assert ran(admission, task, "/title", key=OTHER)["kind"] == "hermes"
    assert world.chats.commanded == [] and renames(world, task) == []
    assert world.chats.chats[chat_id]["title"] != "Blue"


def test_a_rename_that_landed_with_its_answer_lost_is_answered_again_never_made_twice(
        world, admission):
    task, _, chat_id = working(world)

    def landed_then_lost(session_id, params):
        world.chats._session_mutate(session_id, params)
        raise chat_module.NoReply("Hermes stopped answering (session.mutate)")

    world.chats.command_answers["session.mutate"] = landed_then_lost
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue shed")
    revision = world.chats.chats[chat_id]["revision"]
    world.chats.command_answers.clear()
    # The same key asks again under the first try's own request and revision: Hermes answers
    # its receipt, and nothing is renamed a second time.
    assert ran(admission, task, "/title Blue shed")["text"] == "Session title set: Blue shed"
    first, second = [params for _, _, params in world.chats.commanded]
    assert first == second
    assert world.chats.renamed == ["Blue shed"]
    assert world.chats.chats[chat_id]["revision"] == revision


def test_a_lost_rename_never_overwrites_a_title_set_in_desktop_since(world, admission):
    task, _, chat_id = working(world)
    world.chats.command_answers["session.mutate"] = chat_module.NoReply("no answer")
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue shed")
    world.chats.command_answers.clear()
    world.chats.rename(chat_id, "Red shed")  # the person renamed the chat in Desktop
    assert failed(lambda: ran(admission, task, "/title Blue shed")) == \
        "The chat changed before the title was set. Nothing was renamed."
    assert world.chats.chats[chat_id]["title"] == "Red shed"
    first, second = [params for _, _, params in world.chats.commanded]
    assert first == second  # never a new request on a fresh revision
    [record] = renames(world, task)
    assert record["refused"]
    # Asked again after that answer, it is a new rename, on the revision the chat is at now.
    assert ran(admission, task, "/title Blue shed")["text"] == "Session title set: Blue shed"
    assert world.chats.commanded[-1][2]["request_id"] != first["request_id"]


def test_a_rename_that_may_have_landed_stays_unconfirmed_while_hermes_cannot_be_asked(
        world, admission):
    """Asked again under its key while Hermes' list cannot be read, a rename that went out
    without an answer is still the one that may have landed: ``unconfirmed``, never
    ``unavailable`` (which would let the popup ask under a fresh key and revision), and its
    record stays as it was, so the next try is fenced where the first one was."""
    task, _, chat_id = working(world)
    world.chats.command_answers["session.mutate"] = chat_module.NoReply("no answer")
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue shed")
    [record] = renames(world, task)
    world.chats.down = True
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue shed")
    world.chats.down = False
    world.chats.catalog["warning"] = "quick_commands discovery unavailable: bad yaml"
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue shed")
    del world.chats.catalog["warning"]
    assert renames(world, task) == [record]
    world.chats.command_answers.clear()
    world.chats.rename(chat_id, "Red shed")  # the person renamed the chat in Desktop
    assert failed(lambda: ran(admission, task, "/title Blue shed")) == \
        "The chat changed before the title was set. Nothing was renamed."
    first, second = [params for _, _, params in world.chats.commanded]
    assert first == second
    assert world.chats.chats[chat_id]["title"] == "Red shed"


def test_a_rename_is_never_sent_again_on_a_revision_a_turn_moved(world, admission):
    task, _, chat_id = working(world)
    world.chats.command_answers["session.mutate"] = chat_module.Declined(
        "revision_conflict: the session changed")
    assert failed(lambda: ran(admission, task, "/title Blue")) == \
        "The chat changed before the title was set. Nothing was renamed."
    assert len(world.chats.commanded) == 1


def test_a_rename_key_stands_for_its_words(world, admission):
    task, _, _ = working(world)
    world.chats.command_answers["session.mutate"] = chat_module.NoReply("no answer")
    with refused("unconfirmed"):
        ran(admission, task, "/title Blue")
    with refused("conflict"):
        ran(admission, task, "/title Green")
    assert len(world.chats.commanded) == 1


def test_a_title_another_chat_holds_is_refused_with_hermes_words_and_nothing_renamed(
        world, admission):
    task, _, chat_id = working(world)
    other = world.chats.create("Shed plans")
    assert failed(lambda: ran(admission, task, "/title Shed plans")) == \
        f"Title 'Shed plans' is already in use by session {other}"
    assert world.chats.chats[chat_id]["title"] != "Shed plans"
    assert world.chats.chats[other]["title"] == "Shed plans"


def test_hermes_refusing_a_rename_says_its_words_and_a_lost_read_is_unavailable(
        world, admission):
    task, _, _ = working(world)
    world.chats.command_answers["session.mutate"] = chat_module.ChatUnavailable(
        "Title too long (max 100)")
    assert failed(lambda: ran(admission, task, "/title " + "x" * 120)) == \
        "Title too long (max 100)"
    world.chats.command_answers["slash.exec"] = chat_module.NoReply("no answer")
    with refused("unavailable"):  # a read changes nothing: there is nothing to confirm
        ran(admission, task, "/title", key=OTHER)
    with refused("unavailable"):
        ran(admission, task, "/status", key=OTHER)


def test_a_rename_is_held_to_what_the_task_takes_now(world, admission):
    """As a message typed in the box: a finished task's chat is renamed in Hermes, never from
    here, and nothing is written down for it."""
    done, chat_id = result_in_chat(world)
    assert world.control.accept(done)
    with refused("closed"):
        ran(admission, done, "/title Blue")
    assert world.chats.commanded == [] and renames(world, done) == []


# -- The popup's own ---------------------------------------------------------------------------


@pytest.mark.parametrize(("text", "run", "words"), [
    ("/stop", "stop", ""), ("/steer", "steer", ""), ("/queue", "queue", ""), ("/q", "queue", ""),
    ("/help", "help", ""), ("/model", "pills", ""), ("/reasoning high", "pills", "high"),
    ("/queue then blue", "queue", "then blue"), ("/q then blue", "queue", "then blue"),
    ("/steer then blue", "steer", "then blue"), ("/s then blue", "steer", "then blue"),
])
def test_the_popups_own_commands_ask_hermes_nothing(world, admission, text, run, words):
    """``/queue`` and ``/steer`` with words come back for the popup to send as a message of its
    own (its line, Retry and Steer), so nothing goes in from here."""
    task, _, chat_id = working(world)
    answer = ran(admission, task, text)
    assert (answer["kind"], answer["run"], answer["words"]) == ("popup", run, words)
    assert world.chats.commanded == [] and popup(world, chat_id) == []
    # /help lists what the drawer lists, from the same read of Hermes' list
    assert ("menu" in answer) == (run == "help")
    if run == "help":
        assert [c["name"] for c in answer["menu"]["commands"]][:2] == ["title", "stop"]


def test_a_message_naming_the_chat_the_popup_showed_goes_in_only_while_it_is_the_tasks(
        world, admission):
    """The popup sends ``/queue`` and ``/steer`` words as its own message naming the chat it
    showed: one bound to the task since refuses ``moved``, before anything goes in."""
    task, _, chat_id = working(world)
    shown = bound(admission, task)
    message = typed.send(admission, task, key=KEY, text="then blue", chat=shown)
    assert [entry["admission_id"] for entry in popup(world, chat_id)] == [message["id"]]
    fresh = world.chats.create("Paint it")
    board.bind_chat(world.conn, task, fresh, fresh)
    with refused("moved"):
        typed.send(admission, task, key=OTHER, text="then red", chat=shown)
    assert popup(world, fresh) == []


# -- Skills ------------------------------------------------------------------------------------


def test_a_skill_runs_in_hermes_and_nothing_is_asked_or_sent(world, admission):
    """Hermes has no call that runs a skill and nothing else of the name (its
    ``command.dispatch`` may run a quick or plugin command instead), so a skill is found here
    and run in the same chat in Hermes."""
    task, _, chat_id = working(world)
    assert ran(admission, task, "/plan fix the gate") == {
        "status": "ran", "kind": "hermes", "command": "/plan"}
    assert ran(admission, task, "/TIDY")["kind"] == "hermes"
    assert world.chats.commanded == [] and popup(world, chat_id) == []
    assert "command.dispatch" not in chat_module.COMMAND_METHODS


def test_a_skill_sent_from_desktop_reads_as_typed_and_is_never_edited_as_its_words(
        world, admission, reader):
    task, _, chat_id = working(world)
    entry = world.chats.type(chat_id, "[SKILL: plan]\nDo the plan skill.\n\nThe user has "
                                      "provided the following instruction alongside the skill "
                                      "invocation: fix the gate")
    [row] = typed.waiting(world.chats.prompts(chat_id), set())
    assert row["text"] == "/plan fix the gate" and "edit" not in row["can"]
    with refused("unsupported"):
        typed.edit(admission, task, entry["admission_id"], key=OTHER, text="fix the fence")


# -- Everything else ---------------------------------------------------------------------------


@pytest.mark.parametrize("text", ["/new", "/new Shed", "/branch", "/fork", "/compress here"])
def test_hermes_other_commands_stay_in_hermes_with_nothing_run(world, admission, text):
    """Starting another chat, branching or rewriting this one is Hermes' alone."""
    task, _, chat_id = working(world)
    assert ran(admission, task, text) == {
        "status": "ran", "kind": "hermes", "command": text.split()[0]}
    assert world.chats.commanded == [] and popup(world, chat_id) == []


def test_a_renamed_command_answers_hermes_notice_and_an_unknown_one_nothing(world, admission):
    task, _, chat_id = working(world)
    assert ran(admission, task, "/export") == {
        "status": "ran", "kind": "hermes", "command": "/export",
        "text": "`/export` is now `/backup export`."}
    assert ran(admission, task, "/nope words") == {
        "status": "ran", "kind": "unknown", "command": "/nope"}
    world.chats.catalog["warning"] = "plugin command discovery unavailable: boom"
    assert ran(admission, task, "/nope")["kind"] == "hermes"  # it may be one Hermes could not list
    assert world.chats.commanded == [] and popup(world, chat_id) == []


@pytest.mark.parametrize(("key", "text", "chat"), [
    ("short", "/status", None), (KEY, "status", None), (KEY, "/", None), (KEY, "/ status", None),
    (KEY, "/a/b", None), (KEY, "/title " + "x" * typed.LIMIT, None), (KEY, 3, None),
    (KEY, "/status", ""), (KEY, "/status", 3),
])
def test_a_malformed_request_is_refused_before_hermes_is_asked(world, admission, key, text,
                                                                chat):
    task, _, _ = working(world)
    with refused("invalid"):
        chat_commands.run(admission, task, key=key, text=text,
                          chat=bound(admission, task) if chat is None else chat)
    assert world.chats.commanded == [] and world.chats.catalogs == []


# -- The chat it was typed for -----------------------------------------------------------------


def test_nothing_runs_for_a_chat_that_replaced_the_one_shown(world, admission):
    """A task whose chat was deleted gets a new one on its next attempt: a command typed for the
    old one (or a list read for it) is refused, never run on the new one."""
    task, _, chat_id = working(world)
    shown = bound(admission, task)
    fresh = world.chats.create("Paint it")
    board.bind_chat(world.conn, task, fresh, fresh)
    for text in ("/status", "/title Blue", "/queue then blue", "/stop", "/plan x"):
        with refused("moved"):
            ran(admission, task, text, chat=shown)
    with refused("moved"):
        menu(admission, task, chat=shown)
    with refused("moved"):
        typed.send(admission, task, key=OTHER, text="Use red", chat=shown)
    assert world.chats.commanded == [] and world.chats.catalogs == []
    assert world.chats.said == [] and renames(world, task) == []
    assert ran(admission, task, "/status")["text"] == f"/status for {fresh}"


def test_no_chat_a_deleted_one_or_hermes_down_runs_nothing(world, admission):
    task, _, chat_id = working(world)
    lonely = world.control.create("op-lonely", "title", "Wait", assignee="default")
    with refused("no_chat"):
        menu(admission, lonely, chat="local-chat1")
    world.chats.down = True
    with refused("unavailable"):
        menu(admission, task)
    world.chats.down = False
    world.chats.chats[chat_id]["deleted"] = True
    with refused("gone"):
        ran(admission, task, "/status")
    assert world.chats.commanded == []


def test_a_task_without_a_board_row_has_no_chat(admission):
    with refused("no_chat"):
        chat_commands.menu(admission, "missing", "local-chat1")


# -- The real client ---------------------------------------------------------------------------


def test_a_skill_message_reads_back_as_typed_in_the_preview(tmp_path, monkeypatch, reader):
    """As Hermes' own history projects it (``_skill_scaffold_projection``)."""
    import contextlib

    from test_task_chat import MessageRow, Store
    from test_task_chat import hermes as preview_modules

    preview_modules(monkeypatch)
    store = Store()
    expansion = ("[SKILL: plan]\nDo the plan skill.\n\nThe user has provided the following "
                 "instruction alongside the skill invocation: fix the gate")
    store.messages.read_transcript = lambda session_id, request: [
        MessageRow(id=1, session_id=session_id, role="user", content=expansion),
        MessageRow(id=2, session_id=session_id, role="assistant", content=expansion)]
    monkeypatch.setattr(chat_module.Chats, "_store",
                        lambda self: contextlib.nullcontext(store))
    rows = chat_module.Chats(tmp_path).transcript("chat-1")[0]
    assert [r["content"] for r in rows] == ["/plan fix the gate", expansion]


def test_without_hermes_reader_a_message_shows_as_sent(monkeypatch):
    monkeypatch.setitem(sys.modules, "session_rules.turns", None)
    assert chat_module.invoked("[SKILL: plan]") is None
    assert typed.row({"admission_id": "a1", "request_id": typed.PREFIX + KEY, "status": "queued",
                      "payload": {"text": "[SKILL: plan]"}})["text"] == "[SKILL: plan]"


# -- Routes ------------------------------------------------------------------------------------


@pytest.fixture
def routes(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    calls = []
    app = FastAPI()
    app.include_router(route.router)
    monkeypatch.setattr(chat_messages, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(chat_messages, "observe",
                        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}))

    class Fake:
        home = tmp_path

    monkeypatch.setattr(chat_messages, "Admission", lambda home: Fake())

    def menu(admission, task_id, chat):
        calls.append(("menu", task_id, chat))
        return {"commands": [], "skills": [], "warning": None, "known": []}

    def run(admission, task_id, **fields):
        calls.append(("run", task_id, fields))
        return {"status": "ran", "kind": "unknown", "command": "/nope"}

    monkeypatch.setattr(chat_commands, "menu", menu)
    monkeypatch.setattr(chat_commands, "run", run)
    return TestClient(app), owner, link, calls


def test_the_routes_act_only_on_the_resolved_task_for_the_chat_it_showed(routes):
    client, owner, link, calls = routes
    base = f"/task-links/{owner}/{link}/chat/commands"
    read = client.get(base, params={"chat": "c1"})
    assert read.json() == {"status": "resolved", "menu": {"commands": [], "skills": [],
                                                          "warning": None, "known": []}}
    assert read.headers["cache-control"] == "no-store"
    assert client.post(base, json={"key": KEY, "text": "/nope", "chat": "c1"}).json()[
        "kind"] == "unknown"
    assert calls == [("menu", "t", "c1"), ("run", "t", {"key": KEY, "text": "/nope",
                                                        "chat": "c1"})]
    # The chat is the one the popup showed, checked against the task's: never a target, and
    # nothing else in the request names a session, a method or a scope.
    assert client.get(base).status_code == 422
    assert client.post(base, json={"key": KEY, "text": "/x"}).status_code == 422
    for extra in ({"session_id": "s"}, {"method": "m"}):
        assert client.post(base, json={"key": KEY, "text": "/x", "chat": "c1",
                                       **extra}).status_code == 422
    assert client.post(base, json={"key": KEY, "text": 3, "chat": "c1"}).status_code == 422
    assert client.get(f"/task-links/other/{link}/chat/commands",
                      params={"chat": "c1"}).json()["status"] != "resolved"
    assert len(calls) == 2


def test_a_refused_command_says_why(routes, monkeypatch):
    client, owner, link, _ = routes

    def run(admission, task_id, **fields):
        raise typed.Refused("moved")

    monkeypatch.setattr(chat_commands, "run", run)
    answer = client.post(f"/task-links/{owner}/{link}/chat/commands",
                         json={"key": KEY, "text": "/title x", "chat": "c1"}).json()
    assert answer == {"status": "refused", "reason": "moved"}
