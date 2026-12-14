"""The route that previews a file a chat message names, through Hermes' own file read
(task-chat-parity ticket 03). Contract: api/chat-files-contract.md. What counts as a file path
is in test_chat_file_paths.py; the Hermes names the route calls are in
test_host_compatibility.py."""

import base64
import hashlib
import json
import sys
import types

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response
from fastapi.testclient import TestClient

from reminders_kanban.api import chat_files, task_chat, task_links
from reminders_kanban.links import Links


def rows(*messages):
    return [{"id": n, "role": role, "content": content, "timestamp": 1000.0 + n, **extra}
            for n, (role, content, extra) in enumerate(messages, 1)]


SESSION = "chat-1"


class Transcripts:
    """Every chat this Hermes stores, by session id; ``tip`` is where the first one continues."""

    def __init__(self, chats, tip=None):
        self.chats, self.tip = chats, tip

    def transcript(self, session_id):
        tip = self.tip if self.tip and session_id == SESSION else session_id
        return self.chats[session_id], [], None, tip


class Host:
    """Hermes' file reads over real files, as the route calls them. A path a message writes is
    kept under ``disk`` (``at``); every call is recorded, and a path answers with its file or
    raises what ``refusals`` holds for it. ``ssh``: the profile's workspace is another machine,
    which then holds every file but the ``staged`` ones; ``down`` is what dialing it raises.
    ``during[read]`` runs once inside the next read of that kind (``text`` or ``image``), as
    something that changes mid-request. ``untagged``: a Hermes whose picture has no validator.
    ``sealed``: folders whose files it refuses, whatever path reaches them."""

    def __init__(self, disk, files=None, refusals=None, ssh=False):
        self.disk, self.refusals, self.calls = disk.resolve() / "disk", refusals or {}, []
        self.ssh, self.staged, self.down, self.during = ssh, set(), None, {}
        self.untagged, self.sealed = False, []
        for path, data in (files or {}).items():
            self.at(path).parent.mkdir(parents=True, exist_ok=True)
            self.at(path).write_bytes(data)

    def at(self, path):
        return self.disk / path.removeprefix("~").lstrip("/")

    def resolved(self, path):
        return str(self.at(path).resolve())

    def _target(self, kind, path, request, profile, session_id):
        self.calls.append({"read": kind, "path": path, "profile": profile,
                           "session_id": session_id, "request": request})
        if path in self.refusals:
            raise self.refusals[path]
        self.during.pop(kind, lambda: None)()
        target = self.at(path).resolve()
        if any(target.is_relative_to(self.at(folder)) for folder in self.sealed):
            raise HTTPException(status_code=403, detail="Access to sensitive files is not allowed")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        return target, target.stat()

    async def fs_read_text(self, path, request=None, profile=None, session_id=None):
        target, st = self._target("text", path, request, profile, session_id)
        data = target.read_bytes()
        remote = self._remote_fs_backend(path, profile) is not None
        return {"binary": b"\0" in data[:4096], "byteSize": st.st_size, "language": "text",
                "mimeType": "text/plain", "path": REMOTE + path if remote else str(target),
                "text": data[:512 * 1024].decode("utf-8", errors="replace"),
                "truncated": len(data) > 512 * 1024}

    async def fs_read_data_url(self, path, request, profile=None, session_id=None):
        target, st = self._target("image", path, request, profile, session_id)
        encoded = base64.b64encode(target.read_bytes()).decode("ascii")
        if self._remote_fs_backend(path, profile) is not None:
            return {"dataUrl": f"data:image/png;base64,{encoded}"}
        return JSONResponse({"dataUrl": f"data:image/png;base64,{encoded}"},
                            headers={} if self.untagged else {"ETag": self._fs_etag(target, st)})

    def _remote_fs_backend(self, path, profile):
        if self.down:
            raise self.down
        return object() if self.ssh and path not in self.staged else None

    def _fs_etag(self, target, st):  # Hermes 0.23.6 hermes_cli/web_routers/files.py
        identity = f"{target}\0{st.st_dev}\0{st.st_ino}\0{st.st_size}\0{st.st_mtime_ns}"
        return '"' + hashlib.sha256(identity.encode()).hexdigest()[:32] + '"'


REMOTE = "/home/agent"  # where the SSH machine keeps what a message names
HERMES = ("fs_read_text", "fs_read_data_url", "_remote_fs_backend", "_fs_etag")


def hermes(monkeypatch, host):
    """Hermes' files module as this process imports it, holding the host's reads; with no host,
    a process that has no Hermes."""
    package, routers, files = (types.ModuleType(name) for name in (
        "hermes_cli", "hermes_cli.web_routers", "hermes_cli.web_routers.files"))
    package.web_routers, routers.files = routers, files
    for name in HERMES if host else ():
        setattr(files, name, getattr(host, name))
    for module in (package, routers):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    monkeypatch.setitem(sys.modules, files.__name__, files if host else None)
    return files


def gateway(files=None):
    """The app the plugin's routes are mounted on. Given Hermes' files module, it is the gateway:
    it serves Hermes' own file read beside them."""
    app = FastAPI()
    if files:
        app.add_api_route("/api/fs/read-text", files.fs_read_text)
    app.include_router(task_chat.router)
    app.include_router(chat_files.router)
    return app


def bind(tmp_path, monkeypatch, messages, host, tip=None, others=None):
    """The task ``t`` whose chat holds ``messages``, on the gateway, beside any ``others``
    (``{task: (session, messages)}``); every chat is there to read at once. Returns
    ``(client, base path)`` for ``t``; ``client.bases`` has every task's."""
    chats = {"t": (SESSION, messages), **(others or {})}
    bases = {}
    for number, task in enumerate(chats):
        owner, link = Links(tmp_path).bind(f"r{number}", "o", "b", task, "default")
        bases[task] = f"/task-links/{owner}/{link}/chat/files"

    def observe(**binding):
        return {"task": {"id": binding["task"], "assignee": binding["profile"], "title": "T",
                         "body": "", "session_id": chats[binding["task"]][0]},
                "state": "active", "summary": None, "comments": [], "runs": []}

    stored = Transcripts(dict(chats.values()), tip)
    for module in (task_links, task_chat):
        monkeypatch.setattr(module, "observe",
                            lambda **kw: observe(**{k: v for k, v in kw.items() if k != "home"}))
    for module in (task_chat, chat_files):
        monkeypatch.setattr(module, "profile_home", lambda: tmp_path)
        monkeypatch.setattr(module, "Chats", lambda home: stored)
    monkeypatch.delenv("HERMES_PLUGIN_HOST_PROCESS", raising=False)
    files = hermes(monkeypatch, host)
    client = TestClient(gateway(host and files))
    client.bases = bases
    return client, bases["t"]


MESSAGES = rows(
    ("user", "Summarise ~/in.txt", {}),
    ("assistant", "Wrote `/out/report.md`, /out/shot.png and [data](/out/data.bin). "
                  "Also /out/big.txt, /out/blob.txt and ~/.ssh/config.txt", {}),
)
FILES = {"~/in.txt": b"hello", "/out/report.md": b"# Report", "/out/shot.png": b"\x89PNG",
         "/out/data.bin": b"\x00\x01", "/out/big.txt": b"x" * 100, "/out/blob.txt": b"a\0b"}


def test_the_route_previews_text_markdown_and_images_through_hermes(tmp_path, monkeypatch):
    host = Host(tmp_path, FILES)
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host, tip="chat-1b")

    answer = client.get(f"{base}/m2/0?profile=work")
    assert answer.status_code == 200 and answer.headers["cache-control"] == "no-store"
    assert answer.json() == {"status": "ok", "name": "report.md", "size": 8, "kind": "markdown",
                             "text": "# Report", "path": host.resolved("/out/report.md")}
    assert client.get(f"{base}/m1/0").json() == {
        "status": "ok", "name": "in.txt", "size": 5, "kind": "text", "text": "hello",
        "path": host.resolved("~/in.txt")}
    image = client.get(f"{base}/m2/1").json()
    assert image == {"status": "ok", "name": "shot.png", "size": 4, "kind": "image",
                     "media_type": "image/png", "path": host.resolved("/out/shot.png"),
                     "data": base64.b64encode(b"\x89PNG").decode()}

    # Hermes got the path as the message wrote it, the caller's own request and profile, and
    # the chat the task stores: its session, managed-root and sensitive-file checks decide.
    first = host.calls[0]
    assert (first["path"], first["profile"], first["session_id"]) == (
        "/out/report.md", "work", "chat-1b")
    assert first["request"].url.path == f"{base}/m2/0"
    assert host.calls[1]["path"] == "~/in.txt"  # Hermes expands ~, not the plugin
    assert [call["read"] for call in host.calls[2:]] == ["text", "image"]


def test_the_route_reads_only_a_path_written_in_that_message(tmp_path, monkeypatch):
    host = Host(tmp_path, FILES)
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    for miss in ("m2/6", "m2/-1", "m1/1", "m3/0", "m9/0", "m2/x"):
        answer = client.get(f"{base}/{miss}")
        assert answer.status_code in (404, 422), miss
        assert "text" not in answer.text and "data" not in answer.json()
    # A path in the request is never read: not as a query, and not as the entry.
    assert client.get(f"{base}/m2/0?path=/etc/passwd").json()["name"] == "report.md"
    assert client.get(f"{base}//etc/passwd/0").status_code == 404
    assert client.post(f"{base}/m2/0").status_code == 405
    assert [call["path"] for call in host.calls] == ["/out/report.md"]


def test_each_task_previews_only_its_own_messages(tmp_path, monkeypatch):
    # Both chats are there to read: a route that read by the wrong session, or looked a message
    # up across chats, would serve the other task's file.
    theirs = rows(("user", "Hi", {}), ("assistant", "Kept in /vault/plan.md", {}))
    host = Host(tmp_path, {**FILES, "/vault/plan.md": b"theirs"})
    client, mine = bind(tmp_path, monkeypatch, MESSAGES, host, others={"t2": ("chat-2", theirs)})
    other = client.bases["t2"]
    # The same entry id and index name each task's own file.
    assert client.get(f"{mine}/m2/0").json()["text"] == "# Report"
    assert client.get(f"{other}/m2/0").json()["text"] == "theirs"
    assert [(call["path"], call["session_id"]) for call in host.calls] == [
        ("/out/report.md", "chat-1"), ("/vault/plan.md", "chat-2")]
    assert [file["name"] for file in said(client, other)[1]["files"]] == ["plan.md"]
    # What only the other chat names is not there: its second file, its first message's file.
    for miss in ("m2/1", "m1/0"):
        assert client.get(f"{other}/{miss}").status_code == 404
    # A link that is not this owner's answers as the resolver does, and reads nothing.
    link = other.split("/")[3]
    assert client.get(f"/task-links/nobody/{link}/chat/files/m2/0").json()["status"] in (
        "wrong_owner", "not_found")
    assert len(host.calls) == 2


def test_steps_and_tool_output_never_name_a_file_to_read(tmp_path, monkeypatch):
    call = {"id": "c1", "function": {"name": "read_file",
                                     "arguments": json.dumps({"path": "/a/secret.md"})}}
    messages = rows(("user", "Go", {}),
                    ("assistant", "", {"tool_calls": [call], "reasoning": "/a/think.md"}),
                    ("tool", "/a/tool-output.md", {"tool_call_id": "c1"}))
    host = Host(tmp_path, {"/a/secret.md": b"s", "/a/think.md": b"t", "/a/tool-output.md": b"o"})
    client, base = bind(tmp_path, monkeypatch, messages, host)
    for entry in ("m2:c1:0", "m2:r", "m3"):
        assert client.get(f"{base}/{entry}/0").status_code == 404
    assert host.calls == []


@pytest.mark.parametrize("refusal, status", [
    (HTTPException(404, "File not found"), "missing"),
    (HTTPException(403, "Access to sensitive files is not allowed"), "refused"),
    (HTTPException(403, "Path is outside the managed read boundary"), "refused"),
    (HTTPException(403, "File is not readable"), "refused"),
    (HTTPException(413, "File too large"), "too_large"),
    (HTTPException(400, "Path points to a directory"), "not_previewable"),
    (HTTPException(409, "database is live"), "unavailable"),
    (HTTPException(503, "SSH workspace is unavailable"), "unavailable"),
    (RuntimeError("boom"), "unavailable"),
])
def test_each_hermes_refusal_has_its_answer_and_no_bytes(tmp_path, monkeypatch, refusal, status):
    # Only how a refusal is answered: the file is there and readable, and Hermes says no.
    host = Host(tmp_path, {"/out/report.md": b"SECRET"}, {"/out/report.md": refusal})
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    answer = client.get(f"{base}/m2/0")
    assert answer.status_code == 200 and answer.json() == {"status": status, "name": "report.md"}
    assert "SECRET" not in answer.text


def test_a_path_that_reaches_a_refused_file_another_way_is_refused(tmp_path, monkeypatch):
    # Hermes decides on the file a path resolves to, so the route hands it every path exactly as
    # the message wrote it and repeats its answer: it never resolves or opens one itself. (Hermes'
    # own checks are measured live: scripts/hermes-sandbox/capture-files.mjs.)
    host = Host(tmp_path, {"/vault/key.txt": b"SECRET", "/out/report.md": b"fine"})
    host.sealed = ["/vault"]
    host.at("/out/link.txt").symlink_to(host.at("/vault/key.txt"))
    tricks = ["/out/link.txt", "/out/../vault/key.txt", "/vault/key.txt"]
    message = rows(("assistant", " and ".join([*tricks, "/out/report.md"]), {}))
    client, base = bind(tmp_path, monkeypatch, message, host)
    for index, name in enumerate(("link.txt", "key.txt", "key.txt")):
        answer = client.get(f"{base}/m1/{index}")
        assert answer.status_code == 200
        assert answer.json() == {"status": "refused", "name": name}
        assert "SECRET" not in answer.text and "vault" not in answer.text
    assert client.get(f"{base}/m1/3").json()["text"] == "fine"
    assert [call["path"] for call in host.calls] == [*tricks, "/out/report.md"]


def test_an_oversize_or_unpreviewable_file_sends_no_bytes(tmp_path, monkeypatch):
    host = Host(tmp_path, {**FILES, "/out/shot.png": b"p" * 50})
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    monkeypatch.setattr(chat_files, "TEXT_LIMIT", 40)
    monkeypatch.setattr(chat_files, "IMAGE_LIMIT", 40)
    assert client.get(f"{base}/m2/3").json() == {
        "status": "too_large", "name": "big.txt", "path": host.resolved("/out/big.txt")}
    assert client.get(f"{base}/m2/1").json() == {
        "status": "too_large", "name": "shot.png", "path": host.resolved("/out/shot.png")}
    assert [call["read"] for call in host.calls] == ["text", "text"]  # the image was never read
    # A file Hermes let through but Preview does not render says where it is (for Open), with
    # no bytes.
    assert client.get(f"{base}/m2/2").json() == {
        "status": "not_previewable", "name": "data.bin", "path": host.resolved("/out/data.bin")}
    # A text name over bytes that are not text.
    assert client.get(f"{base}/m2/4").json() == {
        "status": "not_previewable", "name": "blob.txt", "path": host.resolved("/out/blob.txt")}


def test_open_gets_a_path_only_for_a_file_read_from_this_machine(tmp_path, monkeypatch):
    # With an SSH workspace Hermes reads the path on that machine. The same pathname on this Mac
    # is another file, so the answer names no path and Desktop offers no Open.
    host = Host(tmp_path, {**FILES, "/out/shot.png": b"p" * 50}, ssh=True)
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    assert client.get(f"{base}/m2/0").json() == {
        "status": "ok", "name": "report.md", "size": 8, "kind": "markdown", "text": "# Report"}
    image = client.get(f"{base}/m2/1").json()
    assert image["status"] == "ok" and "path" not in image
    assert client.get(f"{base}/m2/2").json() == {"status": "not_previewable", "name": "data.bin"}
    monkeypatch.setattr(chat_files, "TEXT_LIMIT", 40)
    assert client.get(f"{base}/m2/3").json() == {"status": "too_large", "name": "big.txt"}
    # A file Hermes keeps on this machine even then (a staged upload) is this machine's.
    host.staged = {"/out/report.md"}
    assert client.get(f"{base}/m2/0").json()["path"] == host.resolved("/out/report.md")
    # A workspace Hermes cannot reach reads nothing.
    host.staged, host.down = set(), HTTPException(503, "SSH workspace is unavailable")
    assert client.get(f"{base}/m2/0").json() == {"status": "unavailable", "name": "report.md"}


@pytest.mark.parametrize("before, after", [(False, True), (True, False)])
def test_a_workspace_that_moves_during_the_read_gets_no_path(tmp_path, monkeypatch, before, after):
    host = Host(tmp_path, FILES, ssh=before)
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    host.during["text"] = lambda: setattr(host, "ssh", after)
    assert "path" not in client.get(f"{base}/m2/0").json()
    # Settled, it answers as the workspace now is.
    assert ("path" in client.get(f"{base}/m2/0").json()) is (not after)


def picture(data):
    return {"status": "ok", "kind": "image", "media_type": "image/png", "size": len(data),
            "data": base64.b64encode(data).decode()}


@pytest.mark.parametrize("stat_stamp", [False, True])
def test_an_images_bytes_size_and_path_are_one_file(tmp_path, monkeypatch, stat_stamp):
    # Hermes resolves the path in one read and sends the picture in another. ``latest.png``
    # can link one image for the first and another for the second.
    one, two = b"A" * 10, b"B" * 30
    host = Host(tmp_path, {"/out/a.png": one, "/out/b.png": two})
    latest = host.at("/out/latest.png")

    def point(target):
        latest.unlink(missing_ok=True)
        latest.symlink_to(host.at(target))

    point("/out/a.png")
    client, base = bind(tmp_path, monkeypatch, rows(("assistant", "See /out/latest.png", {})),
                        host)
    if stat_stamp:
        files = sys.modules["hermes_cli.web_routers.files"]
        del files._fs_etag
        files._fs_stat_stamp = lambda target, st: host._fs_etag(target, st)[1:-1]
    assert client.get(f"{base}/m1/0").json() == {
        **picture(one), "name": "latest.png", "path": host.resolved("/out/a.png")}
    host.during["image"] = lambda: point("/out/b.png")
    assert client.get(f"{base}/m1/0").json() == {"status": "unavailable", "name": "latest.png"}
    # Settled on the other image, all three are that one.
    assert client.get(f"{base}/m1/0").json() == {
        **picture(two), "name": "latest.png", "path": host.resolved("/out/b.png")}
    # Rewritten in place between the reads: the size is the picture's, not the first read's.
    grown = b"C" * 20
    host.during["image"] = lambda: host.at("/out/b.png").write_bytes(grown)
    assert client.get(f"{base}/m1/0").json() == {
        **picture(grown), "name": "latest.png", "path": host.resolved("/out/b.png")}
    # A picture Hermes sends with nothing to tell its file by is not shown beside a path.
    host.untagged = True
    assert client.get(f"{base}/m1/0").json() == {"status": "unavailable", "name": "latest.png"}


def test_an_image_at_exactly_the_cap_is_shown(tmp_path, monkeypatch):
    whole = b"p" * chat_files.IMAGE_LIMIT  # 4 MiB: its base64 ends in padding
    host = Host(tmp_path, {"/out/full.png": whole, "/out/over.png": b"p" * 10})
    message = rows(("assistant", "/out/full.png and /out/over.png", {}))
    client, base = bind(tmp_path, monkeypatch, message, host)
    assert client.get(f"{base}/m1/0").json() == {
        **picture(whole), "name": "full.png", "path": host.resolved("/out/full.png")}
    # One byte more, written after Hermes sized it: the picture's own length decides.
    host.during["image"] = lambda: host.at("/out/over.png").write_bytes(whole + b"p")
    assert client.get(f"{base}/m1/1").json() == {
        "status": "too_large", "name": "over.png", "path": host.resolved("/out/over.png")}


def test_an_image_hermes_will_not_hand_over_is_refused(tmp_path, monkeypatch):
    class NotModified(Host):
        async def fs_read_data_url(self, path, request, profile=None, session_id=None):
            return Response(status_code=304)

    client, base = bind(tmp_path, monkeypatch, MESSAGES, NotModified(tmp_path, FILES))
    assert client.get(f"{base}/m2/1").json() == {"status": "unavailable", "name": "shot.png"}


def test_a_hermes_without_its_file_read_refuses_cleanly(tmp_path, monkeypatch):
    client, base = bind(tmp_path, monkeypatch, MESSAGES, None)
    assert client.get(f"{base}/m2/0").json() == {"status": "unavailable", "name": "report.md"}
    monkeypatch.setattr(chat_files, "profile_home", lambda: None)
    assert client.get(f"{base}/m2/0").json() == {"status": "unavailable_owner"}


def said(client, base):
    """The chat's entries, as ``GET …/chat`` on the same app answers them."""
    return client.get(base.removesuffix("/files")).json()["chat"]["entries"]


def test_only_the_gateways_own_process_previews_a_file(tmp_path, monkeypatch):
    # Hermes serves a secondary profile's plugin routes (and every profile's under
    # ``plugins.isolation: host``) from a plugin host: a bare app in a child process whose
    # environment lacks the launch profile's ``.env``, so its managed files root. There the same
    # functions would decide under another policy than Hermes' own ``/api/fs/read-text``.
    host = Host(tmp_path, FILES)
    client, base = bind(tmp_path, monkeypatch, MESSAGES, host)
    assert client.get(f"{base}/m2/0").json()["status"] == "ok"
    assert [file["name"] for file in said(client, base)[1]["files"]][:2] == [
        "report.md", "shot.png"]

    async def another(path):
        return {}

    lookalike = gateway()
    lookalike.add_api_route("/api/fs/read-text", another)

    def nothing_previews(app):
        elsewhere = TestClient(app)
        assert elsewhere.get(f"{base}/m2/0").json() == {"status": "unavailable",
                                                        "name": "report.md"}
        # Its chat links no path, and a message that links a file itself is drawn inert.
        user, assistant = said(elsewhere, base)
        assert "files" not in user and "inert" not in user
        assert "files" not in assistant and assistant["inert"] is True

    nothing_previews(gateway())  # an app that does not serve Hermes' file read: a plugin host
    nothing_previews(lookalike)  # the path alone proves nothing: it must be Hermes' function
    monkeypatch.setenv("HERMES_PLUGIN_HOST_PROCESS", "1")
    nothing_previews(client.app)  # a plugin host says so in its environment
    assert len(host.calls) == 1


def test_an_entry_id_with_a_slash_still_finds_its_message(tmp_path, monkeypatch):
    said = json.dumps({"summary": "See /out/report.md"})
    finish = {"id": "call/1", "function": {"name": "reminders_kanban_finish", "arguments": said}}
    messages = rows(("user", "Go", {}), ("assistant", "", {"tool_calls": [finish]}),
                    ("tool", "{}", {"tool_call_id": "call/1"}))
    client, base = bind(tmp_path, monkeypatch, messages, Host(tmp_path, FILES))
    assert client.get(f"{base}/m2:call%2F1:0/0").json()["name"] == "report.md"
