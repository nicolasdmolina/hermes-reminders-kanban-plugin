"""Dictation and ``@`` references in the task popup's box (task chat parity, ticket 10), against
the stand-in Hermes: the regular chat's voice relay and its reference list.

The words of a recording are Hermes' own transcription; the plugin adds no path, file or provider.
A reference list is Hermes' own ``complete.path`` for the task's chat, rooted in that chat's
folder, kept to rows Hermes expands when the turn runs; the message goes out as typed and the
popup shows it without the context Hermes attached."""

import asyncio
import sys
import types
from types import SimpleNamespace

import pytest
import test_execution
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from test_execution import start
from test_typed import admission, observed

from reminders_kanban.api import chat_mentions as mentions_route
from reminders_kanban.api import chat_messages, chat_voice
from reminders_kanban.chat_preview import entries, typed_words
from reminders_kanban.execution import chat_mentions, typed
from reminders_kanban.links import Links

world = test_execution.world
admission = admission  # the fixture, used by name

ROOT = [{"text": "@diff", "display": "@diff", "meta": "git diff"},
        {"text": "@staged", "display": "@staged", "meta": "staged diff"},
        {"text": "@file:", "display": "@file:", "meta": "attach file"},
        {"text": "@folder:", "display": "@folder:", "meta": "attach folder"},
        {"text": "@url:", "display": "@url:", "meta": "fetch url"},
        {"text": "@git:", "display": "@git:", "meta": "git log"},
        {"text": "@coder", "display": "@coder", "meta": "profile"}]


def task_with_chat(world, folder=None):
    """A task with its chat, made in ``folder`` (the chat's folder ``session.info`` names)."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    world.chats.folders[chat_id] = None if folder is None else str(folder)
    return task, chat_id


# -- @ references ------------------------------------------------------------------------------


def test_the_list_is_hermes_own_for_the_tasks_chat_kept_to_references_it_expands(
        world, admission, tmp_path):
    task, chat_id = task_with_chat(world, tmp_path)
    world.chats.completions["@"] = ROOT
    rows = chat_mentions.suggest(admission, task, "@")
    assert [row["text"] for row in rows] == ["@diff", "@staged", "@file:", "@folder:", "@url:",
                                            "@git:"]  # an agent mention is Desktop routing
    assert rows[0] == {"text": "@diff", "display": "@diff", "meta": "git diff"}
    assert world.chats.completed == [(chat_id, "@")]


def test_a_search_keeps_hermes_rows_inside_the_chats_folder(world, admission, tmp_path):
    task, chat_id = task_with_chat(world, tmp_path)
    world.chats.completions["@pla"] = [
        {"text": "@folder:plans/", "display": "plans/", "meta": "dir"},
        {"text": "@file:plans/plan one.md", "display": "plan one.md", "meta": "plans"},
        {"text": "@file:../secrets/plan.md", "display": "plan.md", "meta": "../secrets"},
        {"text": "@file:/etc/plan", "display": "plan", "meta": "/etc"},
        {"text": "@planner", "display": "@planner", "meta": "profile"},
        {"text": "not a reference", "display": "x", "meta": ""},
        "junk", {"text": 3}]
    rows = chat_mentions.suggest(admission, task, "@pla")
    assert [row["text"] for row in rows] == ["@folder:plans/", "@file:plans/plan one.md"]
    assert rows[1] == {"text": "@file:plans/plan one.md", "display": "plan one.md",
                       "meta": "plans"}


def test_a_word_that_leaves_the_chats_folder_asks_hermes_nothing(world, admission, tmp_path):
    task, chat_id = task_with_chat(world, tmp_path)
    for word in ("@/etc/", "@file:/Users/", "@folder:~/", "@~/notes", "@file:../x",
                 "@folder:plans/../../", '@file:"/etc/x', "@file:..\\..\\etc\\",
                 "@C:/Users/", "@Trip Plans/../../"):
        assert chat_mentions.suggest(admission, task, word) == [], word
    assert world.chats.completed == []
    # Other kinds are no paths: a git count or a web address is Hermes' to judge.
    for word in ("@git:5", "@url:https://example.com/a/../b"):
        chat_mentions.suggest(admission, task, word)
    assert [word for _, word in world.chats.completed] == ["@git:5", "@url:https://example.com/a/../b"]


def test_only_one_at_word_is_asked_about(world, admission, tmp_path):
    task, _ = task_with_chat(world, tmp_path)
    for word in ("", "plain", "@two\nlines", "@a@b", "@" + "x" * 256, None, 3):
        with pytest.raises(typed.Refused) as refused:
            chat_mentions.suggest(admission, task, word)
        assert refused.value.reason == "invalid", word
    assert world.chats.completed == []


def test_a_task_without_a_chat_or_a_hermes_that_cannot_answer_lists_nothing(
        world, admission, tmp_path):
    bare = world.control.create("op-bare", "title", "Paint it", assignee="default")
    with pytest.raises(typed.Refused) as refused:
        chat_mentions.suggest(admission, bare, "@")
    assert refused.value.reason == "no_chat"
    task, chat_id = task_with_chat(world, tmp_path)
    world.chats.down = True
    with pytest.raises(typed.Refused) as refused:
        chat_mentions.suggest(admission, task, "@")
    assert refused.value.reason == "unavailable"
    world.chats.down = False
    world.chats.chats[chat_id]["deleted"] = True
    with pytest.raises(typed.Refused) as refused:
        chat_mentions.suggest(admission, task, "@")
    assert refused.value.reason == "gone"


def test_a_quoted_path_with_spaces_is_one_word(world, admission, tmp_path):
    """Tab into a folder named with a space (``Trip Plans``) keeps completing: the popup asks for
    the path inside the quote it opened, spaces and all (S8)."""
    task, chat_id = task_with_chat(world, tmp_path)
    (tmp_path / "Trip Plans").mkdir()
    world.chats.completions["@Trip Plans/"] = [
        {"text": "@file:Trip Plans/day one.md", "display": "day one.md", "meta": ""}]
    rows = chat_mentions.suggest(admission, task, "@Trip Plans/")
    assert [row["text"] for row in rows] == ["@file:Trip Plans/day one.md"]
    chat_mentions.suggest(admission, task, "@file:Trip Plans/da")
    assert [word for _, word in world.chats.completed] == ["@Trip Plans/", "@file:Trip Plans/da"]


@pytest.fixture
def linked(tmp_path):
    """A chat's folder with links out of it: a folder link and a file link that leave it, a
    link that stays inside, a dangling link that leaves it, all named with spaces; plus the
    folder itself reached through a link (``/tmp`` is one on macOS)."""
    folder, outside = tmp_path / "chat folder", tmp_path / "outside place"
    (folder / "Trip Plans").mkdir(parents=True)
    (folder / "Trip Plans" / "day one.md").write_text("inside")
    (folder / "notes.md").write_text("inside")
    outside.mkdir()
    (outside / "secret plan.md").write_text("outside")
    (folder / "outside dir").symlink_to(outside, target_is_directory=True)
    (folder / "leaf link.md").symlink_to(outside / "secret plan.md")
    (folder / "inside link.md").symlink_to(folder / "notes.md")
    (folder / "gone link.md").symlink_to(outside / "no such file.md")
    (tmp_path / "chat link").symlink_to(folder, target_is_directory=True)
    return SimpleNamespace(folder=folder, outside=outside, via=tmp_path / "chat link")


LISTED = [{"text": "@folder:outside dir/", "display": "outside dir/", "meta": "dir"},
          {"text": "@file:leaf link.md", "display": "leaf link.md", "meta": ""},
          {"text": "@file:gone link.md", "display": "gone link.md", "meta": ""},
          {"text": "@file:outside dir/secret plan.md", "display": "secret plan.md", "meta": ""},
          {"text": "@file:inside link.md", "display": "inside link.md", "meta": ""},
          {"text": "@folder:Trip Plans/", "display": "Trip Plans/", "meta": "dir"},
          {"text": "@file:Trip Plans/day one.md", "display": "day one.md", "meta": ""},
          {"text": "@file:", "display": "@file:", "meta": "attach file"},
          {"text": "@diff", "display": "@diff", "meta": "git diff"},
          {"text": "@url:https://example.com", "display": "example.com", "meta": ""}]
KEPT = ["@file:inside link.md", "@folder:Trip Plans/", "@file:Trip Plans/day one.md", "@file:",
        "@diff", "@url:https://example.com"]


@pytest.mark.parametrize("through_link", [False, True])
def test_a_link_out_of_the_chats_folder_is_never_listed(world, admission, linked, through_link):
    """A folder link would have Hermes list names from outside the chat's folder, and a file
    link would offer one: each is resolved against the folder Hermes names for the chat (S3)."""
    task, chat_id = task_with_chat(world, linked.via if through_link else linked.folder)
    world.chats.completions["@"] = LISTED
    assert [row["text"] for row in chat_mentions.suggest(admission, task, "@")] == KEPT
    # Inside a link that leaves, nothing is asked: Hermes would list the folder it points at.
    for word in ("@outside dir/", "@file:outside dir/", "@folder:outside dir/", "@outside dir/sec",
                 "@file:outside dir/sec", "@Trip Plans/../outside dir/"):
        world.chats.completions[word] = [{"text": "@file:outside dir/secret plan.md"}]
        assert chat_mentions.suggest(admission, task, word) == [], word
    world.chats.completions["@Trip Plans/"] = LISTED[5:7]
    assert [row["text"] for row in chat_mentions.suggest(admission, task, "@Trip Plans/")] == [
        "@folder:Trip Plans/", "@file:Trip Plans/day one.md"]
    assert [word for _, word in world.chats.completed] == ["@", "@Trip Plans/"]


def test_a_quoted_row_is_checked_as_the_path_it_quotes(world, admission, linked):
    """Hermes reads a quoted reference (``@file:`leaf link.md```) as the path inside the
    quotes, and a line range after a path (``:3-4``) as no part of it: a row is resolved as each
    path Hermes may read, so a link out is never offered (S3)."""
    task, chat_id = task_with_chat(world, linked.folder)
    world.chats.completions["@"] = [
        {"text": "@file:`leaf link.md`"}, {"text": '@file:"leaf link.md"'},
        {"text": "@folder:`outside dir/`"}, {"text": "@file:'outside dir/secret plan.md'"},
        {"text": "@file:`leaf link.md`:3-4"}, {"text": "@file:leaf link.md:3"},
        {"text": "@file:`inside link.md`"}, {"text": "@file:`Trip Plans/day one.md`"},
        {"text": "@file:`inside link.md`:2"}]
    assert [row["text"] for row in chat_mentions.suggest(admission, task, "@")] == [
        "@file:`inside link.md`", "@file:`Trip Plans/day one.md`", "@file:`inside link.md`:2"]


def test_a_row_is_checked_as_the_reference_hermes_reads_when_the_turn_runs(
        world, admission, linked):
    """Hermes reads the reference the box puts in (``@file:notes.md! ``) without the punctuation
    that ends a sentence (``notes.md``), and on macOS keeps a backslash as part of a name: a row
    is resolved as that reference, links and all, never as a path Hermes will not read (S3,
    round 2)."""
    (linked.folder / "kept.md!").write_text("different file")
    (linked.folder / "notes.md").unlink()
    (linked.folder / "notes.md").symlink_to(linked.outside / "secret plan.md")
    for name in ("notes.md!", "notes.md?", "kept.md", "a\\b.md"):
        (linked.folder / name).write_text("inside")
    (linked.folder / "Trip Plans\\day one.md").symlink_to(linked.outside / "secret plan.md")
    (linked.folder / "Trip Plans\\gone").symlink_to(linked.outside, target_is_directory=True)
    task, chat_id = task_with_chat(world, linked.folder)
    world.chats.completions["@"] = [
        {"text": "@file:kept.md!"},
        {"text": "@file:notes.md!"}, {"text": "@file:notes.md?"}, {"text": "@file:notes.md,"},
        {"text": "@file:kept.md"}, {"text": "@file:Trip Plans\\day one.md"},
        {"text": "@folder:Trip Plans\\gone/"}, {"text": "@file:a\\b.md"},
        {"text": "@file:Trip Plans/day one.md"},
        # A name that would have Hermes read a second reference is no row a person picks.
        {"text": "@file:x `\"' @file:notes.md"}, {"text": "@folder:x (@file:notes.md)/"}]
    assert [row["text"] for row in chat_mentions.suggest(admission, task, "@")] == [
        "@file:kept.md", "@file:a\\b.md", "@file:Trip Plans/day one.md"]


@pytest.mark.parametrize("folder", [None, "", "relative/folder", "missing", "a file"])
def test_a_chat_folder_that_cannot_be_checked_lists_no_paths(world, admission, tmp_path, folder):
    """Hermes names no folder, or one that cannot be resolved: no path word is asked about and
    no path row is offered; the kinds and other references still are (fail closed, S3)."""
    (tmp_path / "a file").write_text("x")
    named = {None: None, "": "", "relative/folder": "relative/folder",
             "missing": str(tmp_path / "missing"), "a file": str(tmp_path / "a file")}[folder]
    task, chat_id = task_with_chat(world)
    world.chats.folders[chat_id] = named
    world.chats.completions["@"] = LISTED
    assert [row["text"] for row in chat_mentions.suggest(admission, task, "@")] == [
        "@file:", "@diff", "@url:https://example.com"]
    for word in ("@notes", "@file:", "@Trip Plans/", "@url:x", "@git:3"):
        world.chats.completions[word] = LISTED
        assert chat_mentions.suggest(admission, task, word) == [], word
    assert [word for _, word in world.chats.completed] == ["@"]


@pytest.fixture
def routes(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    calls = []
    app = FastAPI()
    app.include_router(mentions_route.router)
    monkeypatch.setattr(chat_messages, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(chat_messages, "observe",
                        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}))
    monkeypatch.setattr(chat_messages, "Admission", lambda home: SimpleNamespace(home=tmp_path))

    def suggest(admission, task_id, word):
        calls.append((task_id, word))
        return [{"text": "@diff", "display": "@diff", "meta": "git diff"}]

    monkeypatch.setattr(chat_mentions, "suggest", suggest)
    return TestClient(app), owner, link, calls


def test_the_route_asks_only_for_the_resolved_task(routes):
    client, owner, link, calls = routes
    base = f"/task-links/{owner}/{link}/chat/mentions"
    answer = client.get(base, params={"word": "@d"})
    assert answer.json() == {"status": "resolved",
                             "items": [{"text": "@diff", "display": "@diff", "meta": "git diff"}]}
    assert answer.headers["cache-control"] == "no-store"
    assert calls == [("t", "@d")]
    assert client.get(base).status_code == 422  # a word is required
    assert client.get(base, params={"word": "@" + "x" * 256}).status_code == 422
    assert client.get(f"/task-links/other/{link}/chat/mentions",
                      params={"word": "@"}).json()["status"] != "resolved"
    assert client.get(f"/task-links/{owner}/nope/chat/mentions",
                      params={"word": "@"}).json()["status"] != "resolved"
    assert len(calls) == 1


# -- what the popup shows of a message with references -------------------------------------------


def test_a_message_shows_as_typed_without_the_context_hermes_attached():
    expanded = ("Compare @file:plans/a.md with @diff\n\n--- Context Warnings ---\n- big\n\n"
                "--- Attached Context ---\n\n📄 @file:plans/a.md (12 tokens)\n```\nsecret\n```")
    assert typed_words(expanded) == "Compare @file:plans/a.md with @diff"
    assert typed_words("Look\n--- Context Warnings ---\n- @file:x was refused") == "Look"
    assert typed_words("No references here.") == "No references here."
    rows = [{"id": 1, "role": "user", "content": expanded, "timestamp": 1000,
             "display_metadata": {"submission_id": "typed"}}]
    users = [e for e in entries(rows, {"title": "t", "body": ""}, [], [])["entries"]
             if e["kind"] == "user"]
    assert [u["text"] for u in users] == ["Compare @file:plans/a.md with @diff"]


# -- dictation -----------------------------------------------------------------------------------


class Shape:
    def __init__(self, data_url, mime_type):
        self.data_url, self.mime_type = data_url, mime_type


class Speech:
    """Hermes' speech to text as each profile has it, read the way Hermes reads it in that
    profile's scope (``_run_config_scoped``): its ``stt`` settings, the provider they resolve to
    (``none`` when none can run), and whether the profile's transcription runs on another host
    (``host_feature_refusal``). Reading them records nothing, sends nothing and costs nothing."""

    def __init__(self):
        self.profiles = {None: {"enabled": True, "provider": "local_command"},
                         "work": {"enabled": True, "provider": "local_command"}}
        self.elsewhere = set()  # profiles whose transcription runs on another host
        # The providers plugins registered, each with whether it reports it can run.
        self.plugins = {"plug": True, "plug off": False}
        self.scope = self.missing = None
        self.read = []  # the profiles read

    async def scoped(self, profile, fn):
        if profile not in self.profiles:
            raise HTTPException(404, f"Profile '{profile}' not found")
        self.scope = profile
        try:
            self.read.append(profile)
            return fn()
        finally:
            self.scope = None

    def modules(self):
        transcriber = types.ModuleType("speech.transcription.transcriber")
        transcriber._load_stt_config = lambda: dict(self.profiles[self.scope])
        transcriber.is_stt_enabled = lambda config: config.get("enabled", True) is not False
        transcriber._get_provider = lambda config: (config.get("provider") or "none"
                                                    if config.get("enabled", True) else "none")
        transcriber.BUILTIN_STT_PROVIDERS = frozenset({"local", "local_command", "openai"})
        # A command the profile declares (``stt.providers.<name>: type: command``).
        transcriber._resolve_command_stt_provider_config = lambda provider, config: (
            (config.get("providers") or {}).get(provider))
        registry = types.ModuleType("agent.transcription_registry")
        registry.get_provider = lambda name: (
            SimpleNamespace(is_available=lambda: self.plugins[name]) if name in self.plugins
            else None)
        context = types.ModuleType("tools.context")
        context.host_feature_refusal = lambda feature, what: (
            f"{what} runs elsewhere" if feature == "transcription" and self.scope in self.elsewhere
            else None)
        return [types.ModuleType("speech"), types.ModuleType("speech.transcription"), transcriber,
                types.ModuleType("agent"), registry, types.ModuleType("tools"), context]


def _audio(monkeypatch, run, served=True, shape=Shape, speech=None):
    """A request on an app that serves Hermes' transcription, whose audio module holds ``run``
    and its profile scope, with Hermes' speech to text as ``speech`` has it."""
    speech = speech or Speech()
    package = types.ModuleType("hermes_cli")
    routers = types.ModuleType("hermes_cli.web_routers")
    audio = types.ModuleType("hermes_cli.web_routers.audio")
    audio.transcribe_audio_upload, audio.AudioTranscriptionRequest = run, shape
    audio._run_config_scoped = speech.scoped
    package.web_routers, routers.audio = routers, audio
    for module in (package, routers, audio, *speech.modules()):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    route = SimpleNamespace(path="/api/audio/transcribe", endpoint=run)
    return SimpleNamespace(app=SimpleNamespace(routes=[route] if served else []))


def test_dictation_takes_only_hermes_transcription_it_knows_how_to_call(monkeypatch):
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS", raising=False)

    async def run(payload, profile=None):
        return {}

    async def renamed(body, profile=None):
        return {}

    def not_async(payload, profile=None):
        return {}

    assert chat_voice.transcriber(_audio(monkeypatch, run)) == (run, Shape)
    for broken in (renamed, not_async, None):
        assert chat_voice.transcriber(_audio(monkeypatch, broken)) is None
    assert chat_voice.transcriber(_audio(monkeypatch, run, shape=None)) is None
    # Nor a process that is not the gateway's own: its app does not serve Hermes' route.
    assert chat_voice.transcriber(_audio(monkeypatch, run, served=False)) is None
    request = _audio(monkeypatch, run)
    monkeypatch.setenv("HERMES_PLUGIN_HOST_PROCESS", "1")
    assert chat_voice.transcriber(request) is None
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS")
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers.audio", None)  # the import fails
    assert chat_voice.transcriber(request) is None


def _voice(monkeypatch, run, speech=None):
    """The routes on an app that serves ``run`` at Hermes' own path, as the gateway's app does."""
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS", raising=False)
    _audio(monkeypatch, run, speech=speech)
    app = FastAPI()
    app.include_router(chat_voice.router)
    app.add_api_route("/api/audio/transcribe", run, methods=["POST"])
    return TestClient(app)


RECORDING = {"data_url": "data:audio/webm;base64,AAAA", "mime_type": "audio/webm;codecs=opus"}


def test_a_recording_becomes_hermes_words(monkeypatch):
    asked = []

    async def run(payload, profile=None):
        asked.append((payload.data_url, payload.mime_type, profile))
        await asyncio.sleep(0)
        return {"ok": True, "transcript": "  paint the fence blue \n", "provider": "local"}

    client = _voice(monkeypatch, run)
    answer = client.post("/chat/transcribe", params={"profile": "work"}, json=RECORDING)
    assert answer.json() == {"status": "ok", "transcript": "paint the fence blue"}
    assert answer.headers["cache-control"] == "no-store"
    assert asked == [(RECORDING["data_url"], RECORDING["mime_type"], "work")]
    # Nothing in the request names a path, a provider or a model.
    for extra in ({"path": "/etc/passwd"}, {"provider": "openai"}, {"model": "whisper-1"}):
        assert client.post("/chat/transcribe", json={**RECORDING, **extra}).status_code == 422
    assert client.post("/chat/transcribe", json={"data_url": 3}).status_code == 422
    assert len(asked) == 1


def test_silence_and_refusals_come_back_in_hermes_words(monkeypatch):
    answers = iter([{"ok": True, "transcript": "", "provider": "local"},
                    HTTPException(400, "No STT provider configured"),
                    HTTPException(413, "Audio recording is too large"),
                    HTTPException(500, "Transcription failed"),
                    RuntimeError("boom"),
                    "not a dict"])

    async def run(payload, profile=None):
        found = next(answers)
        if isinstance(found, Exception):
            raise found
        return found

    client = _voice(monkeypatch, run)
    said = [client.post("/chat/transcribe", json=RECORDING).json() for _ in range(6)]
    assert said == [{"status": "ok", "transcript": ""},
                    {"status": "failed", "message": "No STT provider configured"},
                    {"status": "too_large", "message": "Audio recording is too large"},
                    {"status": "unavailable", "message": "Transcription failed"},
                    {"status": "unavailable"},
                    {"status": "ok", "transcript": ""}]


def test_a_process_that_cannot_ask_hermes_transcribes_nothing(monkeypatch):
    async def run(payload, profile=None):
        raise AssertionError("never asked")

    client = _voice(monkeypatch, run)
    monkeypatch.setenv("HERMES_PLUGIN_HOST_PROCESS", "1")
    assert client.post("/chat/transcribe", json=RECORDING).json() == {"status": "unavailable"}
    assert client.get("/chat/voice").json() == {"status": "unavailable"}


async def _never(payload, profile=None):
    raise AssertionError("nothing is transcribed to find out")


def test_the_mic_shows_only_where_hermes_can_transcribe_in_the_tasks_profile(monkeypatch):
    """The popup asks before it offers the mic, and again before it opens the microphone: Hermes'
    own reading of the profile's speech to text, in that profile's scope, as its wake word asks
    (``_stt_ready``). Nothing is recorded or transcribed to find out, and no key is read out."""
    speech = Speech()
    speech.profiles.update(off={"enabled": False, "provider": "local_command"},
                           none={"enabled": True, "provider": None},
                           away={"enabled": True, "provider": "local_command"})
    speech.elsewhere.add("away")
    client = _voice(monkeypatch, _never, speech)
    said = {profile: client.get("/chat/voice", params={"profile": profile} if profile else {})
            for profile in (None, "work", "off", "none", "away", "nobody")}
    assert {profile: answer.json()["status"] for profile, answer in said.items()} == {
        None: "ready", "work": "ready", "off": "unavailable", "none": "unavailable",
        "away": "unavailable", "nobody": "unavailable"}
    assert all(answer.headers["cache-control"] == "no-store" for answer in said.values())
    assert speech.read == [None, "work", "off", "none", "away"]  # each in its own profile
    # A plugin host child, or a Hermes without the scope, offers no mic and reads nothing.
    monkeypatch.setenv("HERMES_PLUGIN_HOST_PROCESS", "1")
    assert client.get("/chat/voice").json() == {"status": "unavailable"}
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS")
    del sys.modules["hermes_cli.web_routers.audio"]._run_config_scoped
    assert client.get("/chat/voice").json() == {"status": "unavailable"}
    assert len(speech.read) == 5


def test_the_mic_shows_only_for_a_provider_hermes_can_run(monkeypatch):
    """A profile may name a provider nothing provides any more (a plugin removed, a command
    deleted): Hermes would refuse the recording (``provider_not_registered``), so the mic is not
    offered and nothing is taken. A built-in Hermes resolved, a command the profile declares and
    a registered plugin that reports it can run are (S2, round 2)."""
    asked = []

    async def run(payload, profile=None):
        asked.append(profile)
        return {"ok": True, "transcript": "words"}

    speech = Speech()
    speech.profiles.update(
        gone={"enabled": True, "provider": "removed"},
        builtin={"enabled": True, "provider": "openai"},
        command={"enabled": True, "provider": "mine",
                 "providers": {"mine": {"type": "command", "command": "say"}}},
        plugin={"enabled": True, "provider": "plug"},
        resting={"enabled": True, "provider": "plug off"})
    client = _voice(monkeypatch, run, speech)
    said = {profile: client.get("/chat/voice", params={"profile": profile}).json()["status"]
            for profile in ("gone", "builtin", "command", "plugin", "resting")}
    assert said == {"gone": "unavailable", "builtin": "ready", "command": "ready",
                    "plugin": "ready", "resting": "unavailable"}
    for profile in ("gone", "resting"):
        assert client.post("/chat/transcribe", params={"profile": profile},
                           json=RECORDING).json() == {"status": "unavailable"}
    assert asked == []
    # A plugin that cannot say whether it runs offers no mic either.
    speech.plugins["plug"] = None
    assert client.get("/chat/voice", params={"profile": "plugin"}).json() == {
        "status": "unavailable"}


def test_a_recording_is_taken_only_while_the_profile_can_transcribe(monkeypatch):
    """Checked again as the recording comes in: speech to text turned off since the mic was
    shown transcribes nothing."""
    asked = []

    async def run(payload, profile=None):
        asked.append(profile)
        return {"ok": True, "transcript": "words"}

    speech = Speech()
    client = _voice(monkeypatch, run, speech)
    assert client.post("/chat/transcribe", params={"profile": "work"},
                       json=RECORDING).json()["status"] == "ok"
    speech.profiles["work"]["enabled"] = False
    assert client.post("/chat/transcribe", params={"profile": "work"},
                       json=RECORDING).json() == {"status": "unavailable"}
    speech.profiles["work"].update(enabled=True)
    speech.elsewhere.add("work")
    assert client.post("/chat/transcribe", params={"profile": "work"},
                       json=RECORDING).json() == {"status": "unavailable"}
    assert client.post("/chat/transcribe", params={"profile": "nobody"},
                       json=RECORDING).json() == {"status": "unavailable"}
    assert asked == ["work"]
