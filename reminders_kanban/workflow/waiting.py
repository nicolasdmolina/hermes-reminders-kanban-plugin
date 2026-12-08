"""When a task started waiting on the person (attention-contract.md, `waiting_since`)."""

import json
from datetime import UTC, datetime

from reminders_kanban.execution.recovery import failure, result_run


def _hold(row):
    """What the owner itself holds a row for, where no Hermes run marks the start, or None."""
    status = row.get("status")
    if status in {"needs_reconciliation", "preparation_attention"}:
        return [status]
    # An Every occurrence series held for you to decide (recurring-contract.md).
    if row.get("series_state") == "needs_reconciliation":
        return ["series"]
    guard = row.get("guard") or {}
    if guard.get("status") == "paused":
        return ["paused", guard.get("reason")]
    return None


def stamp_hold(db, key, row):
    """Records `held_since` on a row entering a hold and keeps it while the hold lasts.

    A row already held the same way before this was recorded keeps no start: its wait is unknown,
    never the time of this save.
    """
    hold = _hold(row)
    if hold is None:
        row.pop("held_since", None)
        return
    before = db.execute("SELECT state FROM delegated WHERE source=?", (key,)).fetchone()
    previous = json.loads(before[0]) if before else None
    if previous is None or _hold(previous) != hold:
        row["held_since"] = datetime.now(UTC).isoformat()
    elif "held_since" in previous:
        row["held_since"] = previous["held_since"]
    else:
        row.pop("held_since", None)


def _at(seconds):
    return datetime.fromtimestamp(seconds, UTC).isoformat() if seconds else None


def waiting_since(state, required, observed, row):
    """The moment the task entered what `required` answers: the end of the run that asked,
    delivered or failed, else the owner's own hold. None when nothing records it."""
    if required is None:
        return None
    runs = observed.get("runs") or []
    if state == "result":
        run_id = result_run(observed)
        return _at(next((r.get("ended_at") for r in runs if r.get("id") == run_id), None))
    if state == "question":
        # Scheduling can append a synthetic record after the run that asked.
        return _at(next((r.get("ended_at") for r in reversed(runs)
                         if r.get("outcome") != "scheduled"), None))
    found = failure(observed) if state in {"failed", "ready"} else None
    if found:
        return _at(found[0]["ended_at"])
    return row.get("held_since")
