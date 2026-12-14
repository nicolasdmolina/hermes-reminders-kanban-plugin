import ast
import inspect
import os
import re
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

from reminders_kanban.api import chat_files, chat_voice, delegation, host_files
from reminders_kanban.chat_preview import files as chat_paths
from reminders_kanban.execution import UnsupportedControl, chat_mentions


def test_task_state_conflict_is_reported_as_attention():
    def preview():
        raise UnsupportedControl("previous worker has not stopped")

    assert delegation.run(SimpleNamespace(preview=preview)) == {
        "status": "attention", "reason": "previous worker has not stopped"
    }


# --- the Hermes file reads the chat-file preview calls (api/host_files.py) --------------------


async def _read(path, request=None, profile=None, session_id=None):
    return {}


def _gateway(monkeypatch, served=True, **names):
    """A request on an app that serves Hermes' file read, in a process whose Hermes files module
    holds ``names``."""
    package = types.ModuleType("hermes_cli")
    routers = types.ModuleType("hermes_cli.web_routers")
    files = types.ModuleType("hermes_cli.web_routers.files")
    for name, value in names.items():
        setattr(files, name, value)
    package.web_routers, routers.files = routers, files
    for module in (package, routers, files):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    route = SimpleNamespace(path="/api/fs/read-text", endpoint=names.get("fs_read_text"))
    return SimpleNamespace(app=SimpleNamespace(routes=[route] if served else []))


def test_chat_file_preview_takes_only_hermes_reads_it_knows_how_to_call(monkeypatch):
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS", raising=False)
    whole = {"fs_read_text": _read, "fs_read_data_url": _read,
             "_remote_fs_backend": lambda path, profile: None,
             "_fs_etag": lambda target, st: ""}
    found = host_files.reader(_gateway(monkeypatch, **whole))
    assert (found.text, found.image) == (_read, _read)

    async def renamed(file, request=None):
        return {}

    def not_async(path, request=None, profile=None, session_id=None):
        return {}

    # A Hermes that dropped a name, renamed an argument or stopped being async previews nothing.
    broken = [{name: value for name, value in whole.items() if name != dropped}
              for dropped in whole]
    broken += [{**whole, "fs_read_data_url": renamed}, {**whole, "fs_read_text": not_async},
               {**whole, "_remote_fs_backend": lambda path: None}]
    for names in broken:
        assert host_files.reader(_gateway(monkeypatch, **names)) is None, names
    # Nor does a process that is not the gateway's own (tests/test_chat_files.py).
    assert host_files.reader(_gateway(monkeypatch, served=False, **whole)) is None
    request = _gateway(monkeypatch, **whole)
    assert host_files.reader(request) is not None
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers.files", None)  # the import fails
    assert host_files.reader(request) is None


def test_chat_file_preview_route_awaits_hermes_on_the_requests_own_task():
    # Hermes binds the profile scope on the request's task and its reads are coroutines.
    assert inspect.iscoroutinefunction(chat_files.chat_file)


def test_this_hermes_has_the_file_reads_the_chat_file_preview_calls():
    """The reader's contract (api/host_files.py) against a Hermes checkout's source, read and
    never imported:

        RK_HERMES_SOURCE=<Hermes checkout> uv run pytest tests/test_host_compatibility.py
    """
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")
    tree = ast.parse((Path(source) / "hermes_cli/web_routers/files.py").read_text())
    takes = lambda node: {a.arg for a in node.args.args + node.args.kwonlyargs}  # noqa: E731
    # The two reads are coroutines that take what the route passes them.
    reads = {node.name: node for node in tree.body if isinstance(node, ast.AsyncFunctionDef)}
    for name in host_files.READS:
        assert name in reads, name
        assert set(host_files.TAKES) <= takes(reads[name]), name
    # The checks made beside them are plain functions with the arguments they are given.
    checks = {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
    for name, given in host_files.checks(checks).items():
        assert name in checks, name
        assert set(given) <= takes(checks[name]), name
    # Hermes serves its text read at the route the gateway's own process is told by.
    routes = [call.args[0] for call in reads[host_files.READS[0]].decorator_list
              if isinstance(call, ast.Call) and call.args]
    served = [route.value for route in routes if isinstance(route, ast.Constant)]
    assert host_files.ROUTE in served
    # A plugin host child is marked by the variable this plugin looks for.
    isolation = ast.parse((Path(source) / "hermes_cli/plugin_isolation.py").read_text())
    marks = [node.value.value for node in isolation.body if isinstance(node, ast.Assign)
             and any(getattr(target, "id", None) == "HOST_PROCESS_ENV" for target in node.targets)]
    assert marks == [host_files.HOSTED]



def test_this_hermes_has_the_transcription_dictation_calls():
    """The transcriber's contract (api/chat_voice.py) against a Hermes checkout's source, read
    and never imported: a coroutine at Hermes' own route taking the recording and the profile,
    whose request model holds exactly the two fields the popup sends."""
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")
    tree = ast.parse((Path(source) / "hermes_cli/web_routers/audio.py").read_text())
    runs = {node.name: node for node in tree.body if isinstance(node, ast.AsyncFunctionDef)}
    run = runs[chat_voice.RUN]
    assert [a.arg for a in run.args.args] == list(chat_voice.TAKES)
    routes = [call.args[0] for call in run.decorator_list if isinstance(call, ast.Call)]
    assert [route.value for route in routes if isinstance(route, ast.Constant)] == [
        chat_voice.ROUTE]
    imported = {alias.name for node in tree.body if isinstance(node, ast.ImportFrom)
                for alias in node.names}
    assert chat_voice.SHAPE in imported
    models = ast.parse((Path(source) / "hermes_cli/web_models.py").read_text())
    shape = next(node for node in models.body
                 if isinstance(node, ast.ClassDef) and node.name == chat_voice.SHAPE)
    fields = [node.target.id for node in shape.body if isinstance(node, ast.AnnAssign)]
    assert fields == list(chat_voice.Recording.model_fields)


def test_this_hermes_lists_references_in_the_chats_own_folder():
    """``Chats.complete`` against a Hermes checkout's shared gateway: ``complete.path`` is served,
    takes the chat and the word, and roots its listing in the chat's policy folder."""
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")
    controls = (Path(source) / "gateway/session_controls.py").read_text()
    assert "handlers['complete.path'] = partial(complete_path, self)" in controls
    handler = (Path(source) / "gateway/session_complete_path.py").read_text()
    tree = ast.parse(handler)
    run = next(node for node in tree.body
               if isinstance(node, ast.AsyncFunctionDef) and node.name == "complete_path")
    allowed = next(node for node in ast.walk(run) if isinstance(node, ast.Set))
    assert {"session_id", "word"} <= {element.value for element in allowed.elts}
    assert "server._path_completion_items(word, policy.cwd, None, True)" in handler
    # The folder a word lists is tidied before it is listed, as ``chat_mentions._under`` tidies it.
    listing = (Path(source) / "tui_gateway/methods_complete.py").read_text()
    assert "search_dir = pth.normpath(search_dir)" in listing
    # session.info names that same folder, which the popup checks before anything is listed.
    info = (Path(source) / "gateway/session_local.py").read_text()
    assert "**({'cwd': policy.cwd} if policy else {})," in info
    assert "policy = policy_for_source(authority.runner, live.source)" in info


def _hermes_reading(source):
    """Hermes' reading of a reference when the turn runs (``agent/context_references.py``): its
    patterns and the functions ``parse_context_references`` reads a message with, taken from the
    source and run on their own, the module never imported."""
    import __future__

    tree = ast.parse((Path(source) / "agent/context_references.py").read_text())
    names = {"_QUOTED_REFERENCE_VALUE", "REFERENCE_PATTERN", "_PLUGIN_REFERENCE_PATTERN",
             "_FILE_VALUE_PATTERN", "TRAILING_PUNCTUATION", "_OPENERS", "_NEEDS_QUOTING",
             "format_reference_value", "_strip_trailing_punctuation", "_strip_reference_wrappers",
             "_parse_file_reference_value", "parse_context_references"}
    named = lambda node: (  # noqa: E731
        {getattr(target, "id", None) for target in node.targets}
        if isinstance(node, ast.Assign) else {getattr(node, "name", None)})
    taken = [node for node in tree.body if named(node) & names]
    module = ast.Module(body=taken, type_ignores=[])
    space = {"re": re, "_context_reference_providers": {}, "BUILTIN_PREFIXES": set(),
             "ContextReference": lambda raw, kind, target, *rest: SimpleNamespace(
                 kind=kind, target=target)}
    exec(compile(module, "context_references.py", "exec",  # noqa: S102 - Hermes' own source
                 flags=__future__.annotations.compiler_flag), space)
    assert names <= set(space)
    return space


ROWS = ["notes.md", "notes.md!", "notes.md?", "notes.md,", "notes.md.", "Trip Plans/day one.md",
        "a\\b.md", "Trip Plans\\day one.md", "x.md:3", "x.md:3-4", "leaf link.md:3", "(x).md",
        "x).md", "x.md)", "a b)", "`leaf link.md`", '"leaf link.md"', "'a b'", "`a b`:2",
        "a`b c", "a`b\"c d", "a`b\"c'd e", "Trip Plans/", "dir!/", "x @file:y", "me@2x.png",
        "x (@file:y)", "[a]", "{a}", "<a>", "~x", "!", "a\tb"]


def test_this_hermes_reads_a_reference_the_way_the_list_checks_it():
    """``chat_mentions`` checks a row as the reference Hermes reads when the turn runs: the same
    patterns, and for every row the box may put in, the same path Hermes reads, or none where
    Hermes would read anything but that one reference (S3, round 2)."""
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")
    hermes = _hermes_reading(source)
    assert chat_mentions.REFERENCE.pattern == hermes["REFERENCE_PATTERN"].pattern
    assert chat_mentions.FILE_VALUE.pattern == hermes["_FILE_VALUE_PATTERN"].pattern
    assert chat_mentions.NEEDS_QUOTING.pattern == hermes["_NEEDS_QUOTING"].pattern
    assert chat_mentions.TRAILING == hermes["TRAILING_PUNCTUATION"]
    assert chat_mentions.OPENERS == hermes["_OPENERS"]
    read = hermes["parse_context_references"]
    for kind in ("file", "folder"):
        for value in ROWS:
            assert chat_mentions._quoted(value) == hermes["format_reference_value"](value), value
            for text in (f"@{kind}:{chat_mentions._quoted(value)} ", f"@{kind}:{value} "):
                ours, refs = chat_mentions._target(kind, text), read(text)
                if ours is not None:
                    assert [(ref.kind, ref.target) for ref in refs] == [(kind, ours)], text
                elif "@" not in value:
                    assert [ref.kind for ref in refs] != [kind], text
    # Hermes joins the path to the chat's folder, unchanged, and resolves it, links and all.
    resolving = (Path(source) / "agent/context_references.py").read_text()
    assert "resolved = (cwd / Path(os.path.expanduser(target))).resolve()" in resolving
    assert ("allowed_root_path = Path(allowed_root).expanduser().resolve() if allowed_root is "
            "not None else cwd_path") in resolving
    assert "        path.relative_to(root)\n" in resolving


def test_this_hermes_says_whether_a_profile_can_transcribe_without_transcribing():
    """``chat_voice.ready`` against a Hermes checkout: the profile scope its audio routes run
    in, and the speech to text reads its wake word makes (``_stt_ready``), none of which records,
    transcribes or reads a key out."""
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")

    def functions(relative):
        tree = ast.parse((Path(source) / relative).read_text())
        return {node.name: [a.arg for a in node.args.args] for node in tree.body
                if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)}, tree

    audio, tree = functions("hermes_cli/web_routers/audio.py")
    assert audio[chat_voice.SCOPED] == ["profile", "fn"]
    assert any(isinstance(node, ast.AsyncFunctionDef) and node.name == chat_voice.SCOPED
               for node in tree.body)
    stt, _ = functions(chat_voice.SPEECH.replace(".", "/") + ".py")
    assert (stt["_load_stt_config"], stt["is_stt_enabled"], stt["_get_provider"]) == (
        [], ["stt_config"], ["stt_config"])
    context, _ = functions(chat_voice.CONTEXT.replace(".", "/") + ".py")
    assert context["host_feature_refusal"] == ["feature", "what"]
    said = (Path(source) / "speech/transcription/transcriber.py").read_text()
    assert 'host_feature_refusal("transcription", "Transcription")' in said
    wake = (Path(source) / "speech/wake_word/listener.py").read_text()
    assert 'is_stt_enabled(stt_config) and _get_provider(stt_config) != "none"' in wake
    # The provider named is one Hermes has, looked for where it transcribes with it
    # (``_route_stt_provider``): a built-in, a command the profile declares, a plugin's (S2).
    imported = {alias.name for node in ast.parse(said).body if isinstance(node, ast.ImportFrom)
                for alias in node.names}
    assert {"BUILTIN_STT_PROVIDERS", "_resolve_command_stt_provider_config"} <= imported
    route = said[said.index("def _route_stt_provider("):said.index("def _no_provider_error(")]
    order = ["if provider in BUILTIN_STT_PROVIDERS:",
             "_resolve_command_stt_provider_config(provider, stt_config)",
             "_dispatch_to_plugin_provider("]
    assert all(step in route for step in order)
    assert sorted(order, key=route.index) == order
    command = (Path(source) / "speech/transcription/command.py").read_text()
    assert "_resolve_command_stt_provider_config = partial(_resolve_command_config," in command
    declared = (Path(source) / "speech/command_provider.py").read_text()
    assert ("def _resolve_command_config(\n    provider: str, config: dict[str, Any], "
            "reserved: frozenset[str])") in declared
    for step in ('key = (provider or "").lower().strip()',
                 "from agent.transcription_registry import get_provider",
                 "plugin_provider = get_provider(key)",
                 "available = plugin_provider.is_available()",
                 "if not available:"):
        assert step in command, step
    registry = (Path(source) / (chat_voice.REGISTRY.replace(".", "/") + ".py")).read_text()
    assert "_registry.export(globals())" in registry
    exported = (Path(source) / "agent/provider_registry.py").read_text()
    assert "get_provider=self.get_provider" in exported


def test_this_hermes_reads_a_media_tag_the_way_the_chat_file_reader_writes_it_out():
    """The media rule ``chat_preview/files.py`` writes out again (``_sent``) against a Hermes
    checkout's own (``apps/desktop/src/lib/chat-messages/parts.ts``): the same extensions, and
    each line of the rule as tests/fixtures/hermes-media-tags.txt holds it. A Hermes that reads
    a tag another way fails here before a place names a file the host would not."""
    source = os.environ.get("RK_HERMES_SOURCE")
    if not source:
        pytest.skip("set RK_HERMES_SOURCE=<Hermes checkout>")
    parts = (Path(source) / "apps/desktop/src/lib/chat-messages/parts.ts").read_text()
    listed = parts.split("const MEDIA_DELIVERY_EXTS = [", 1)[1].split("]", 1)[0]
    assert tuple(re.findall(r"'([^']+)'", listed)) == chat_paths.MEDIA_EXTS
    lines = parts.splitlines()
    rule = (Path(__file__).parent / "fixtures/hermes-media-tags.txt").read_text().splitlines()
    assert len(rule) == 13
    for line in rule:
        assert lines.count(line) == 1, line
