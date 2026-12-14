"""Dictation in the task popup's box: Hermes' own transcription of a recording. See
chat-voice-contract.md."""

import importlib
import inspect
import os

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, StrictStr
from starlette.exceptions import HTTPException

from reminders_kanban.api.chat_messages import _answer
from reminders_kanban.api.host_files import HOSTED

router = APIRouter()

ROUTE = "/api/audio/transcribe"
AUDIO = "hermes_cli.web_routers.audio"
RUN, SHAPE = "transcribe_audio_upload", "AudioTranscriptionRequest"
# The profile scope Hermes' audio routes run in, and the speech to text its wake word reads.
SCOPED = "_run_config_scoped"
SPEECH, CONTEXT = "speech.transcription.transcriber", "tools.context"
# The providers plugins register, where Hermes looks one up to transcribe with it.
REGISTRY = "agent.transcription_registry"
TAKES = ("payload", "profile")
# Hermes takes at most 25 MB of audio; base64 and the data URL's head come on top.
LIMIT = 36_000_000
REFUSALS = {400: "failed", 413: "too_large"}


class Recording(BaseModel):
    model_config = ConfigDict(extra="forbid")
    data_url: StrictStr = Field(max_length=LIMIT)
    mime_type: StrictStr | None = Field(default=None, max_length=200)


def transcriber(request):
    """Hermes' ``transcribe_audio_upload``, the coroutine behind its ``/api/audio/transcribe``
    (``hermes_cli.web_routers.audio``), with its request model, or None. It holds every check
    on the recording (data URL, type, size) and transcribes with the profile's own speech to
    text settings.

    Only the gateway's own process transcribes, the one whose app serves that route with this
    very function: a plugin host child runs on a bare app whose environment lacks the launch
    profile's ``.env`` (the provider's keys), as for the file reads (``host_files.reader``).
    None too when this Hermes does not have it as it is called here."""
    if os.environ.get(HOSTED) == "1":
        return None
    try:
        audio = importlib.import_module(AUDIO)
    except Exception:  # noqa: BLE001 - any import failure means the same: no transcriber
        return None
    run, shape = getattr(audio, RUN, None), getattr(audio, SHAPE, None)
    if not (inspect.iscoroutinefunction(run) and inspect.isclass(shape)):
        return None
    if any(argument not in inspect.signature(run).parameters for argument in TAKES):
        return None
    served = any(getattr(route, "path", None) == ROUTE and getattr(route, "endpoint", None) is run
                 for route in request.app.routes)
    return (run, shape) if served else None


def _runs(speech, provider, config):
    """Whether Hermes has the provider ``_get_provider`` named, where ``_route_stt_provider``
    looks for it: a built-in (named only when it can run), a command the profile declares, or a
    plugin's that is registered and says it can run. A name nothing provides any more (a plugin
    removed) would be refused (``provider_not_registered``)."""
    if not isinstance(provider, str) or provider == "none":
        return False
    if provider in speech.BUILTIN_STT_PROVIDERS:
        return True
    if speech._resolve_command_stt_provider_config(provider, config) is not None:
        return True
    found = importlib.import_module(REGISTRY).get_provider(provider.lower().strip())
    return found is not None and found.is_available() is True


def _ready_here():
    """In the profile's scope: whether its transcription runs on this host
    (``host_feature_refusal``, as ``transcribe_audio`` asks it) and its speech to text is on
    with a provider Hermes has and can run (``_runs``). Reads settings only."""
    if importlib.import_module(CONTEXT).host_feature_refusal("transcription", "Transcription"):
        return False
    speech = importlib.import_module(SPEECH)
    config = speech._load_stt_config()
    return bool(speech.is_stt_enabled(config)) and _runs(speech, speech._get_provider(config),
                                                         config)


async def ready(request, profile):
    """Whether Hermes can transcribe a recording for ``profile`` here: the gateway's own
    transcriber (``transcriber``), and the profile's speech to text read in that profile's
    scope (``_run_config_scoped``). Nothing is recorded or transcribed to find out, and no key is
    read out. False for a profile Hermes does not know, or a Hermes that answers another way."""
    if transcriber(request) is None:
        return False
    try:
        scoped = getattr(importlib.import_module(AUDIO), SCOPED, None)
        if not inspect.iscoroutinefunction(scoped):
            return False
        return await scoped(profile, _ready_here) is True
    except Exception:  # noqa: BLE001 - an unknown profile, or settings it cannot read: no mic
        return False


@router.get("/chat/voice")
async def voice(request: Request, profile: str | None = None):
    """Whether the popup offers the mic: ``ready`` or ``unavailable``."""
    return _answer({"status": "ready" if await ready(request, profile) else "unavailable"})


@router.post("/chat/transcribe")
async def transcribe(body: Recording, request: Request, profile: str | None = None):
    # Async: Hermes' transcription is a coroutine, awaited on the request's own profile scope.
    found = transcriber(request)
    if found is None or not await ready(request, profile):
        return _answer({"status": "unavailable"})
    run, shape = found
    try:
        said = await run(shape(data_url=body.data_url, mime_type=body.mime_type), profile)
    except HTTPException as error:
        detail = error.detail if isinstance(error.detail, str) else ""
        return _answer({"status": REFUSALS.get(error.status_code, "unavailable"),
                        **({"message": detail[:300]} if detail else {})})
    except Exception:  # noqa: BLE001 - a Hermes that answers some other way transcribes nothing
        return _answer({"status": "unavailable"})
    words = said.get("transcript") if isinstance(said, dict) else None
    return _answer({"status": "ok", "transcript": words.strip() if isinstance(words, str) else ""})
