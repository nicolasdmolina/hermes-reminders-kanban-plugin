"""Authenticated, read-only task resolution. See task-links-contract.md."""

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from reminders_kanban.api.preview import profile_home
from reminders_kanban.links import Links

router = APIRouter()


def observe(*, board, task, profile, home=None):
    # Resolution reads the requesting profile's own store; it creates one only to take in old tasks.
    import sqlite3

    from reminders_kanban.execution import TaskControl
    from reminders_kanban.execution import board as store
    from reminders_kanban.execution.runner import Backend
    from reminders_kanban.execution.stop import progress as run_stop
    from reminders_kanban.runtime import board_for

    home = home or profile_home()
    path = store.path_for(home)
    if board != board_for(home):
        raise KeyError(task)
    if path.exists() or store.legacy_path(path).exists():
        store.connect(path).close()  # takes in tasks from before the store moved, once
    else:
        raise KeyError(task)
    with sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("BEGIN")
        control = TaskControl(connection, Backend(None))
        observed = control.observe(task)
        # A stop or pause is done only once Hermes verified it (ADR 004): while Hermes is still
        # clearing the chat the task still works, and a stop that gave up needs the person.
        if observed["state"] in {"stopped", "paused"}:
            progress = control.stop_progress(task)
            if progress:
                observed["state"] = "active" if progress == "stopping" else "needs_reconciliation"
        # Each attempt says where its own stop is, so the page calls it Stopped only once verified.
        verdicts = {run.id: run_stop(control.backend, connection, run)
                    for run in control.backend.list_runs(connection, task)}
        for run in observed["runs"]:
            run["stop_progress"] = verdicts.get(run["id"])
        return observed


@router.get("/task-links/{owner_id}/{link_id}")
def resolve(owner_id: str, link_id: str, occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    destination = dict(owner_id=owner_id, link_id=link_id, occurrence_id=occurrence)
    home = profile_home()
    result = (
        Links(home).resolve(owner_id, link_id, observe, occurrence)
        if home
        else dict(status="unavailable_owner", destination=destination, actions=[])
    )
    return JSONResponse(result, headers={"Cache-Control": "no-store"})
