"""POST /attention/snooze: set or clear a Needs you task's snooze (#164), and
POST /attention/snooze/acknowledge: clear a woke task's Woke mark once it is opened (#165).

Contract: reminders_kanban/api/attention-contract.md ("Snooze").
"""

from datetime import datetime

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from reminders_kanban.api.attention import run
from reminders_kanban.api.delegation import Service

router = APIRouter()


class Snooze(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: str = Field(min_length=1)
    token: str = Field(min_length=1)
    until: datetime | None = None
    clear: bool = False

    @model_validator(mode="after")
    def until_or_clear(self):
        # until: null means indefinitely, so an absent until is not the same as null.
        if self.clear == ("until" in self.model_fields_set):
            raise ValueError("send until (null for indefinitely) or clear")
        if self.until is not None and self.until.tzinfo is None:
            raise ValueError("until needs a time zone")
        return self


@router.post("/attention/snooze")
def snooze(body: Snooze, response: Response, owner: Service):
    response.headers["Cache-Control"] = "no-store"
    return run(owner, snooze=body.model_dump())


class Acknowledge(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: str = Field(min_length=1)


@router.post("/attention/snooze/acknowledge")
def acknowledge(body: Acknowledge, response: Response, owner: Service):
    response.headers["Cache-Control"] = "no-store"
    return run(owner, acknowledge=body.model_dump())
