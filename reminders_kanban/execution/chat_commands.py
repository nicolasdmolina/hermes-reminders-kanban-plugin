"""Slash commands typed in a task popup's box (task chat parity, ticket 08): the regular Hermes
chat's composer commands, for the task's own chat.

One table (``COMMANDS``) says which commands the popup offers and how each runs there. Hermes'
command list for the chat (``commands.catalog``, read for its newest segment without attaching
it, so under its own profile and workspace and with no session hook run: ``Chats.command``)
gives their names, aliases and descriptions, and the chat's skills. Nothing else Hermes knows
runs from the popup: it stays in Hermes (``hermes``), and the popup offers to open the same chat
there with the command in its box.

Hermes matches a typed name whatever its case and with ``_`` for ``-`` (``norm``), and may run a
quick command (a shell command from the profile's config) or a plugin command for it. So a
command runs here only while Hermes listed every kind of command for the chat and no quick or
plugin command matches any of its names or aliases, Hermes' own included (``_ours``); otherwise
it stays in Hermes.

- ``output``: Hermes' answer for the chat (``slash.exec`` with the bare command, which Hermes
  answers in its own process for these three), shown above the box. With words after it it
  stays in Hermes.
- ``title``: the chat's title, as the regular chat's ``/title`` does it. With words, a rename
  (``session.mutate``, operation ``rename``) fenced on the chat's revision under a request id
  that is written on the task's run (``renames``, by the popup's key) before it goes out: the
  same key asked again goes under that same fence, so a rename that landed is answered from
  Hermes' receipt and one the chat changed past is refused, never sent again over a newer
  title. Bare, Hermes' answer (``slash.exec``).
- ``help``, ``stop``, ``queue``, ``steer``: the popup's own (its command list, its Stop, and its
  box's send, which puts the words after ``/queue`` or ``/steer`` in as the person's message
  under the command's key and steers a ``/steer`` one, as the box's Steer does), so nothing here.
  The answer only says which, with the words.
- ``pills``: the box's model and effort pills (``/model``, ``/reasoning``), the popup's too.
  Never listed.
- A skill: listed to find, and run in Hermes. Hermes has no call that runs a skill and nothing
  else of the name: ``command.dispatch`` runs a quick or plugin command of the name first.

Hermes' renamed commands answer its own notice (``retired``), and a name it does not know
``unknown``: neither runs anything. A command itself is never sent as words.

Every request names the chat the popup showed (``chat``: its conversation id, which compression
keeps). It is compared with the task's own under the board's lock and never used as a target:
a task whose chat was replaced refuses ``moved``.

Refusals (``typed.Refused``): ``invalid`` (no command, a malformed key or chat), ``no_chat``,
``moved``, ``closed`` (the task takes no rename now), ``not_yet``, ``conflict`` (the key was used
for other words), ``gone`` (the chat was deleted), ``unavailable`` (Hermes could not be reached:
nothing ran), ``unconfirmed`` (a rename went out without an answer: the same key asks again) and
``failed`` (Hermes refused it; ``message`` is its words).
"""

import re
import time
from typing import NamedTuple

from reminders_kanban.execution import board, runner, typed
from reminders_kanban.execution.chat import (
    RENAME,
    ChatMissing,
    ChatUnavailable,
    Declined,
    NoReply,
)
from reminders_kanban.execution.typed import WAIT, Refused


class Use(NamedTuple):
    run: str
    takes: bool = False  # it takes words after it
    about: str | None = None  # where the popup does less than Hermes' description says
    # Hermes' own aliases for it (its command registry, 0.23.6): a quick command of one of these
    # names takes the alias over in the chat's list, so the list alone no longer shows it.
    aliases: tuple = ()


COMMANDS = {
    "status": Use("output"),
    "context": Use("output", aliases=("ctx",)),
    "usage": Use("output", about="Show token usage and rate limits"),
    "title": Use("title", takes=True),
    "help": Use("help", about="Show the commands you can use here"),
    "stop": Use("stop"),
    "steer": Use("steer", takes=True, aliases=("s",)),
    "queue": Use("queue", takes=True, about="Queue a prompt for the next turn", aliases=("q",)),
    "model": Use("pills"),
    "reasoning": Use("pills"),
}
UNLISTED = ("pills",)
# Hermes' composer rule for a command at the start of the box (``SLASH_COMMAND_RE``).
SLASH = re.compile(r"/([^\s/]*)(?:\s|$)")
USAGE = re.compile(r"\s*\(usage: .*\)$")
# Hermes' catalog says it could not list one of these, so a name may be one it did not show.
UNLISTABLE = ("quick_commands discovery unavailable", "plugin command discovery unavailable",
              "skill discovery unavailable")
CHANGED = "The chat changed before the title was set. Nothing was renamed."


def parse(text):
    """``(name, words)`` of a slash command at the start of ``text``, the name lowercased, or
    None."""
    found = SLASH.match(text) if isinstance(text, str) else None
    if not found or not found.group(1):
        return None
    return found.group(1).lower(), text[found.end():].strip()


def norm(name):
    """A command name as Hermes matches it (``normalize_command_name``)."""
    return str(name).strip().lstrip("/").lower().replace("_", "-")


def _clean(catalog):
    """Whether Hermes could list every kind of command for the chat."""
    warning = str(catalog.get("warning") or "")
    return not catalog.get("plugin_discovery_error") and not warning.startswith(UNLISTABLE)


def _canon(catalog):
    """Every name and alias Hermes lists, matched as Hermes matches them, to its command's."""
    return {norm(alias): norm(canonical)
            for alias, canonical in (catalog.get("canon") or {}).items()}


def _others(catalog):
    """The quick and plugin commands' names: Hermes may run one of these for a name that
    matches."""
    quick = [key for category in catalog.get("categories") or ()
             if category.get("name") == "User commands"
             for key, _ in category.get("pairs") or ()]
    return {norm(name) for name in (*quick, *(catalog.get("plugin_commands") or {}))}


def _skills(catalog):
    return {norm(key) for key in catalog.get("skills") or {}}


def known(catalog):
    """Every name Hermes knows for the chat, offered here or not: the drawer never takes
    another row for one of these typed whole."""
    retired = {norm(name) for name in catalog.get("retired") or {}}
    return sorted(set(_canon(catalog)) | _others(catalog) | _skills(catalog) | retired)


def _names(catalog, own):
    """The command ``own`` and its aliases, as Hermes lists them (a quick command can fold to
    the same name as an alias)."""
    return {own} | {norm(alias) for alias, canonical in (catalog.get("canon") or {}).items()
                    if norm(canonical) == own}


def _ours(catalog, name):
    """The popup's command ``name`` stands for in the chat's list (its own name or an alias), or
    None: also when Hermes could not list every command, or a quick or plugin command matches
    any name of it, Hermes' own aliases included (a quick command ``/Q`` takes ``/q`` over in
    the list, and with it the only sign that ``/q`` was ``/queue``'s)."""
    folded = norm(name)
    own = _canon(catalog).get(folded)
    if own not in COMMANDS or not _clean(catalog):
        return None
    if (_names(catalog, own) | set(COMMANDS[own].aliases) | {folded}) & _others(catalog):
        return None
    return own


def _execable(catalog, own):
    """Whether Hermes answers the bare command itself (``slash.exec``): its entry does not
    refuse it."""
    return ((catalog.get("commands") or {}).get(f"/{own}") or {}).get("slash_exec") is not False


def _skill(catalog, name):
    """Whether ``name`` is a skill and nothing else in the chat's list, which Hermes listed
    whole."""
    folded = norm(name)
    return (_clean(catalog) and folded in _skills(catalog)
            and folded not in _canon(catalog) and folded not in _others(catalog))


def menu_of(catalog):
    """What the drawer lists: ``{"commands": [{"name", "about", "aliases", "run", "takes",
    "category"}], "skills": [{"name", "about", "usage", "origin"}], "warning", "known"}``, in
    Hermes' order for the commands, under Hermes' category for each, and most used first for
    the skills (Hermes' own ranking: usage, then name)."""
    about, category = {}, {}
    for group in catalog.get("categories") or ():
        for key, _ in group.get("pairs") or ():
            category.setdefault(norm(key), group.get("name"))
    for key, description in catalog.get("pairs") or ():
        about.setdefault(norm(key), USAGE.sub("", str(description or "")))
    commands, seen = [], set()
    for key, _ in catalog.get("pairs") or ():
        name = norm(key)
        use = COMMANDS.get(name)
        if use is None or use.run in UNLISTED or name in seen or _ours(catalog, name) != name:
            continue
        if use.run == "output" and not _execable(catalog, name):
            continue
        seen.add(name)
        commands.append({"name": name, "about": use.about or about.get(name, ""),
                         "aliases": sorted(_names(catalog, name) - {name}),
                         "run": use.run, "takes": use.takes, "category": category.get(name)})
    skills = [{"name": key[1:], "about": about.get(norm(key), ""),
               "usage": int(info.get("usage") or 0), "origin": info.get("origin")}
              for key, info in (catalog.get("skills") or {}).items()
              if isinstance(info, dict) and _skill(catalog, key)]
    skills.sort(key=lambda skill: (-skill["usage"], skill["name"]))
    return {"commands": commands, "skills": skills,
            "warning": str(catalog.get("warning") or "") or None, "known": known(catalog)}


def decide(catalog, name, words):
    """What a typed command does in the popup: ``{"kind", "command", ...}`` and, for one that
    asks Hermes, the ``call`` (``(method, params)``) that makes it."""
    command = f"/{name}"
    retired = {norm(old): notice for old, notice in (catalog.get("retired") or {}).items()}
    if retired.get(norm(name)):
        return {"kind": "hermes", "command": command, "text": str(retired[norm(name)])}
    own = _ours(catalog, name)
    if own is None:
        unknown = _clean(catalog) and norm(name) not in known(catalog)
        return {"kind": "unknown" if unknown else "hermes", "command": command}
    use, command = COMMANDS[own], f"/{own}"
    if use.run == "title" and words:
        return {"kind": "output", "command": command,
                "call": ("session.mutate", {"operation": RENAME, "payload": {"title": words}})}
    if use.run in ("output", "title"):
        if words or not _execable(catalog, own):
            return {"kind": "hermes", "command": command}
        return {"kind": "output", "command": command, "call": ("slash.exec", {"command": command})}
    return {"kind": "popup", "command": command, "run": use.run, "words": words}


def _bound(conn, task_id, chat):
    """The task, when its chat is still the one the popup showed (``chat``)."""
    task = board.get_task(conn, task_id)
    if board.chat_of(task) is None:
        raise Refused("no_chat")
    if chat != board.chat_of(task):
        raise Refused("moved")
    return task


def _valid(chat):
    return isinstance(chat, str) and 0 < len(chat) <= 256


def menu(admission, task_id, chat):
    """The drawer's commands and skills for the task's chat (``menu_of``). Raises
    ``Refused``."""
    if not _valid(chat):
        raise Refused("invalid")
    with admission.reading() as conn:
        task = _bound(conn, task_id, chat)
    try:
        catalog, _ = admission.runner.chats.command(task.session_id, lambda catalog: None,
                                                    deadline=time.monotonic() + WAIT)
    except ChatMissing:
        raise Refused("gone") from None
    except ChatUnavailable:
        raise Refused("unavailable") from None
    return menu_of(catalog)


def _renamed(conn, task_id, key):
    """``(run_id, record)`` of a rename asked for under this key, or ``(None, None)``."""
    for run in reversed(board.list_runs(conn, task_id)):
        for record in (run.metadata or {}).get("renames") or ():
            if record.get("key") == key:
                return run.id, record
    return None, None


def _keep(conn, run_id, key, record=None, **fields):
    """Write ``record`` for this key on the run (replacing an earlier try), or merge ``fields``
    into the one there."""
    with board.write_txn(conn):
        kept = list((board.get_run(conn, run_id).metadata or {}).get("renames") or [])
        at = next((i for i, old in enumerate(kept) if old.get("key") == key), None)
        new = record if record is not None else {**(kept[at] if at is not None else {}), **fields}
        if at is None:
            kept.append(new)
        else:
            kept[at] = new
        runner._note(conn, run_id, renames=kept)


def run(admission, task_id, *, key, text, chat):
    """Run one command typed in the task's popup for its chat (``decide``). Returns
    ``{"status": "ran", "kind", "command", ...}``: ``output`` with Hermes' ``text``, ``popup``
    with the popup's own ``run`` (``COMMANDS``) and the ``words`` after the command (and the
    ``menu`` for ``help``), ``hermes`` (it stays in Hermes; ``text`` is Hermes' notice for a
    renamed one) or ``unknown``. Raises ``Refused``."""
    parsed = parse(text)
    if parsed is None or not isinstance(key, str) or not typed.KEY.fullmatch(key) \
            or len(text) > typed.LIMIT or not _valid(chat):
        raise Refused("invalid")
    name, words = parsed
    digest = typed._digest(text)
    chats = admission.runner.chats
    decided = {}

    def plan(catalog):
        decided.update(decide(catalog, name, words))
        # A partial catalog or a new alias collision cannot settle an earlier mutation.
        # Never offer to replay it in Desktop without the original revision.
        if uncertain and not renaming():
            raise Refused("unconfirmed")
        return decided.get("call")

    def renaming():
        return decided.get("call", ("",))[0] == "session.mutate"

    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        session_id = _bound(conn, task_id, chat).session_id
        run_id, record = _renamed(conn, task_id, key)
        uncertain = record is not None and not record.get("refused")
        target = []

        def ready(fence):
            if record is not None and record.get("digest") != digest:
                raise Refused("conflict")
            try:
                task = typed._open(admission, conn, task_id)
                typed._clear(chats, conn, task)
                with board.write_txn(conn):
                    typed._still(conn, task_id)
                    at = run_id or typed._latest(conn, task)
                    _keep(conn, at, key, {"key": key, "digest": digest, **fence})
            except (Refused, typed._Shut) as refused:
                # A try that may still land is not "not sent yet": the same key asks again.
                raise Refused("unconfirmed" if uncertain and refused.reason == "not_yet"
                              else refused.reason) from None
            target.append(at)

        fence = ({part: record[part] for part in ("request", "revision", "session")}
                 if uncertain else None)
        try:
            catalog, answer = chats.command(session_id, plan, deadline=deadline, fence=fence,
                                            ready=ready)
        except Declined as refusal:
            if renaming() and target:
                _keep(conn, target[0], key, refused=True)  # Hermes answered: nothing landed
            said = str(refusal)
            raise Refused("failed", CHANGED if "revision_conflict" in said else said) from None
        except ChatMissing:
            raise Refused("gone") from None
        except NoReply:
            raise Refused("unconfirmed" if uncertain or (renaming() and target)
                          else "unavailable") from None
        except ChatUnavailable:
            # A rename this key sent before may have landed, also when Hermes could not be asked
            # even for the chat's list this time: never "nothing ran", so the same key asks again
            # under that rename's own fence (a new one could go over a newer title).
            raise Refused("unconfirmed" if uncertain else "unavailable") from None
    out = {name: value for name, value in decided.items() if name != "call"}
    if decided.get("run") == "help":
        return {"status": "ran", **out, "menu": menu_of(catalog)}
    if decided.get("call") is None:
        return {"status": "ran", **out}
    if not renaming():
        return {"status": "ran", **out, "text": str(answer.get("output") or "")}
    title = str(answer.get("title") or "").strip() or words
    return {"status": "ran", **out, "text": f"Session title set: {title}"}  # Desktop's words
