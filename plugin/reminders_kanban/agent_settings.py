"""The agent's settings on this Mac (ADR 005): which lists pickup starts from, and the model
and reasoning new task chats start with.

Saved in this profile's plugin state (``reminders-kanban/agent-settings.json``), never in
Hermes' ``config.yaml``. Each Mac has its own file, so each Mac keeps its own model.

- ``pickup_lists``: None ("Same as board", the default) or the list ids automatic starts may
  come from. Automatic first prompts check it again after their chat is ready.
- ``model``: None (Hermes default) or ``{"model", "provider"}``.
- ``reasoning``: None (Hermes default) or one of Hermes' effort levels.
"""

import fcntl
import json
from contextlib import contextmanager

from reminders_kanban.links.setup import atomic

FILE = "reminders-kanban/agent-settings.json"
# Hermes' levels (hermes_constants.VALID_REASONING_EFFORTS) plus "none" (thinking off).
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
DEFAULTS = {"pickup_lists": None, "model": None, "reasoning": None}


class Invalid(ValueError):
    """A setting the plugin does not save."""


class Unreadable(ValueError):
    """The settings file exists but cannot be read: nothing may be guessed from it."""

    def __init__(self):
        super().__init__("agent settings unreadable")


def read(home, *, strict=False):
    """The saved settings; defaults when nothing was saved. An existing file that cannot be read
    gives the defaults too, unless ``strict``: then ``Unreadable``, so a reader that would widen
    something (pickup lists) refuses instead of guessing."""
    path = home / FILE
    try:
        saved = json.loads(path.read_text())
        if not isinstance(saved, dict):
            raise ValueError("not an object")
    except FileNotFoundError:
        return dict(DEFAULTS)
    except (OSError, ValueError) as exc:
        if strict:
            raise Unreadable() from exc
        return dict(DEFAULTS)
    settings = dict(DEFAULTS)
    for field in DEFAULTS.keys() & saved.keys():
        try:
            settings.update(validate({field: saved[field]}))
        except Invalid as exc:
            if strict:
                raise Unreadable() from exc
    return settings


@contextmanager
def locked(home):
    """Order a settings change and an automatic first prompt across profile processes."""
    directory = home / "reminders-kanban"
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "agent-settings.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def validate(patch):
    """The patch as it will be saved. Raises ``Invalid``."""
    out = {}
    unknown = set(patch) - set(DEFAULTS)
    if unknown:
        raise Invalid(f"unknown setting: {sorted(unknown)[0]}")
    if "pickup_lists" in patch:
        lists = patch["pickup_lists"]
        if lists is not None and not (
                isinstance(lists, list) and all(isinstance(i, str) and i for i in lists)):
            raise Invalid("pickup_lists must be null or a list of list ids")
        out["pickup_lists"] = None if lists is None else list(dict.fromkeys(lists))
    if "model" in patch:
        model = patch["model"]
        if model is not None and not (
                isinstance(model, dict) and set(model) <= {"model", "provider"}
                and isinstance(model.get("model"), str) and model["model"].strip()
                and isinstance(model.get("provider", ""), str)):
            raise Invalid("model must be null or {model, provider}")
        out["model"] = None if model is None else {
            "model": model["model"].strip(), "provider": str(model.get("provider") or "").strip()}
    if "reasoning" in patch:
        if patch["reasoning"] is not None and patch["reasoning"] not in EFFORTS:
            raise Invalid("reasoning must be null or a Hermes effort level")
        out["reasoning"] = patch["reasoning"]
    return out


def task_launch(choice):
    """One task's own model, as Delegate sent it: ``{"model", "provider"}`` plus ``reasoning``
    when the person picked a level for this task (None = Hermes' default for that model).
    Raises ``Invalid``."""
    wrong = Invalid("launch must be {model, provider} with an optional reasoning")
    if not (isinstance(choice, dict) and choice.get("model")
            and set(choice) <= {"model", "provider", "reasoning"}):
        raise wrong
    out = validate({"model": {k: choice[k] for k in ("model", "provider") if k in choice}})["model"]
    if not out["provider"]:
        raise wrong
    if "reasoning" in choice:
        out.update(validate({"reasoning": choice["reasoning"]}))
    return out


def save(home, patch, *, board_lists=None):
    """Merge ``patch`` into the saved settings and return them. Raises ``Invalid`` and
    ``OSError`` (nothing is written then)."""
    patch = validate(patch)
    with locked(home):
        current = read(home, strict=True)
        chosen = patch.get("pickup_lists")
        if board_lists is not None and chosen and not set(chosen).issubset(board_lists()):
            raise Invalid("pickup_lists_changed")
        current.update(patch)
        atomic(home / FILE, json.dumps(current).encode())
        return current


def _route_options(home, provider):
    try:
        from hermes_cli.config import load_config_readonly
        from hermes_cli.runtime_provider import _maybe_apply_codex_app_server_runtime
        from hermes_cli.runtime_provider_custom import _get_named_custom_provider
        from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    except ImportError:
        return {}
    token = set_hermes_home_override(home)
    try:
        config = load_config_readonly()
        default = config.get("model")
        default = default if isinstance(default, dict) else {}
        custom = _get_named_custom_provider(provider, config=config, resolve_credentials=False)
        endpoint = custom or (default if provider == default.get("provider") else {})
        mode = _maybe_apply_codex_app_server_runtime(
            provider="custom" if custom else provider, requested_provider=provider,
            api_mode=endpoint.get("api_mode") or "", model_cfg=default)
        return {"api_mode": mode, "base_url": endpoint.get("base_url")}
    finally:
        reset_hermes_home_override(token)


def default_level(home):
    """Hermes' own level for a chat that names none: the profile's ``agent.reasoning_effort``,
    read the way Desktop's composer reads it (``false``, which YAML's ``off`` and ``no`` are too,
    ``"false"`` and ``"disabled"`` are thinking off). None when it names none of Hermes' levels or
    this Hermes cannot say."""
    try:
        from hermes_cli.config import load_config_readonly
        from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    except ImportError:
        return None
    token = set_hermes_home_override(home)
    try:
        agent = load_config_readonly().get("agent")
    except Exception:
        return None
    finally:
        reset_hermes_home_override(token)
    value = agent.get("reasoning_effort") if isinstance(agent, dict) else None
    if value is False:
        return "none"
    value = value.strip().lower() if isinstance(value, str) else ""
    value = "none" if value in ("false", "disabled") else value
    return value if value in EFFORTS else None


def supported_efforts(provider, model, *, home=None):
    """The levels Hermes' entry clamp accepts for this route (``route_supported_efforts``), or
    None when this Hermes cannot say."""
    return supported_efforts_each([(provider, model)], home=home)[0]


def supported_efforts_each(models, *, home=None):
    """``supported_efforts`` for each ``(provider, model)``, in the order given. A provider's
    route is read once, however many of its models are asked about."""
    try:
        from agent.reasoning_effort import route_supported_efforts
    except ImportError:
        return [None] * len(models)
    routes, out = {}, []
    for provider, model in models:
        try:
            if provider not in routes:
                routes[provider] = _route_options(home, provider) if home else {}
            out.append(list(route_supported_efforts(
                provider or None, model or None, **routes[provider])))
        except Exception:
            out.append(None)
    return out


def clamp(effort, provider, model, *, home=None):
    """``effort`` as this route would send it (Hermes' ``clamp_effort``); unchanged when this
    Hermes cannot say."""
    try:
        from agent.reasoning_effort import clamp_effort

        return clamp_effort(effort, supported_efforts(provider, model, home=home))
    except Exception:
        return effort


def _matches(row, provider):
    wanted = (provider or "").strip().lower()
    aliases = row.get("aliases")
    aliases = (str(a).lower() for a in aliases) if isinstance(aliases, list) else ()
    names = {str(row.get("slug") or "").lower(), *aliases}
    return wanted in names


def available(catalog, model):
    """Whether ``model`` (``{"model", "provider"}``) is a model this Hermes lists now: a provider
    row whose slug or alias matches lists it, and not among its unavailable ones. The same rule
    as ``modelAvailable`` in ``ui/src/lib/agent-settings.js``."""
    if not isinstance(catalog, dict) or not isinstance(catalog.get("providers"), list) or not model:
        return False
    for row in catalog.get("providers") or ():
        if not isinstance(row, dict) or not _matches(row, model.get("provider")):
            continue
        models = row.get("models")
        unavailable = row.get("unavailable_models")
        if unavailable is None:
            unavailable = []
        if (isinstance(models, list) and isinstance(unavailable, list)
                and model["model"] in models and model["model"] not in unavailable):
            return True
    return False


def launch(home, task=None):
    """What a new task chat should be created with: ``{"model", "provider", "reasoning"}``
    (each may be missing), from this Mac's saved choice. ``task`` is the model the person picked
    for this one task (``task_launch``): it replaces the Mac's model, and the Mac's reasoning
    unless the task names its own. The model is only a request here; ``Chats.begin`` checks it
    against Hermes' catalog before sending it."""
    settings = read(home)
    out = {}
    if settings["model"]:
        out.update(settings["model"])
    if settings["reasoning"]:
        out["reasoning"] = settings["reasoning"]
    out.update(task or {})
    return {field: value for field, value in out.items() if value is not None}
