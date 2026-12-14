"""Attempt-scoped recovery. Evidence enters only through the trusted owner API."""


def result_run(observation):
    """The run whose result is on the card: the newest one that handed back for review."""
    return next((r.get("id") for r in reversed(observation.get("runs") or [])
                 if r.get("outcome") == "review_requested"), None)


def refused_result(row, observation):
    """The refusal standing on the card's result, or None: Accept's own answer once it was
    pressed (the row's ``accept_refused``, while it is for that run), else the steer mark on
    the result's run. A result whose turn took a steered message is held from the start, so the
    card offers Retry in Accept's place before anyone presses Accept (ADR 004)."""
    from reminders_kanban.execution import held_result

    run_id = result_run(observation)
    if observation.get("state") != "result" or run_id is None:
        return None
    refused = row.get("accept_refused")
    if refused and refused.get("run_id") == run_id:
        return refused
    run = next(r for r in observation["runs"] if r.get("id") == run_id)
    if (run.get("metadata") or {}).get("steered"):
        return dict(run_id=run_id, reason=held_result(run.get("metadata")), kind="retry")
    return None


def failure(observation):
    runs = observation.get("runs", [])
    if not runs or observation["state"] in {"active", "result", "done", "stopped", "question"}:
        return None
    # Scheduling can append a synthetic record without starting another worker.
    # It must not erase a prior interrupted attempt's unresolved effects.
    run = next((r for r in reversed(runs) if r.get("outcome") != "scheduled"), None)
    if run is None or not run.get("ended_at"):
        return None
    if (run.get("outcome") == "blocked"
            and observation.get("task", {}).get("block_kind") == "needs_input"):
        # Explicitly answered questions continue from the same retained blocked run.
        return None
    if run.get("outcome") in {"completed", "review_requested"}:
        return None
    # Crashed, blocked, reclaimed, timed-out and unknown terminal outcomes are interruptions,
    # never evidence that repeating external actions is safe. The store produces no other cause.
    return run, "ordinary"


class Recovery:
    def __init__(self, control):
        self.control = control
        self.result_update = None

    def observe(self, row):
        state = self.current(row, self.control.observe(row["task_id"]))
        if state is None:
            row.pop("recovery", None)
        else:
            row["recovery"] = state
        return row

    def current(self, row, observed):
        """The recovery the observed failure needs, or None: the row's own while it is for that
        run, else a new one that needs a check. ``observe`` saves it; a read shows it before the
        owner's next tick does, so a failure never reads without what it needs (#230)."""
        found = failure(observed)
        if observed["state"] not in {"result", "ready", "paused", "failed"}:
            return None
        run = next((r for r in reversed(observed.get("runs") or [])
                    if r.get("outcome") != "scheduled"), None)
        if not run:
            return None
        state = row.get("recovery")
        session_id = (observed.get("task") or {}).get("session_id")
        if not state or state["run_id"] != run["id"]:
            state = dict(run_id=run["id"], reconciliation="required", evidence=None,
                         authorized=False)
        saved_target = state.get("result_update")
        target = saved_target if isinstance(saved_target, dict) else None
        if run.get("chat") and not (target and target.get("admission_id")):
            target = self.control.result_update_target(session_id, run)
        if found is None and not target:
            return None
        cause = found[1] if found else "ordinary"
        # A row saved before 0.1.0-beta.3 may still carry a cause the store no longer reports.
        state = dict(state, cause=cause, access_repaired=False, next_check_at=None)
        if target != saved_target:
            state["authorized"] = False
        reason = self.control.result_update_reason(session_id, target) if target else None
        if target:
            state["result_update"] = target
            if reason:
                state.update(reason=reason, authorized=False)
            else:
                state.pop("reason", None)
        else:
            state.pop("result_update", None)
        state["occupied"] = observed.get(
            "host_status"
        ) == "running" or not self.control._workers_stopped(row["task_id"])
        retry = reason is None if target else state["reconciliation"] == "resolved"
        state.update(column="Needs you", action="retry" if retry else "reconcile")
        return state

    def reconcile(self, row, *, run_id, evidence):
        """Owner-only receipt after inspecting actual external outcomes, never HTTP input.

        Evidence must describe completed effects and safe remaining work; it is passed
        to the next supervised worker. The adapter cannot infer arbitrary tool effects.
        """
        self.observe(row)
        state = row.get("recovery")
        if not state or state["run_id"] != run_id or state["occupied"]:
            raise ValueError("stale attempt or worker still alive")
        if not isinstance(evidence, str) or not evidence.strip():
            raise ValueError("inspected external outcomes required")
        state.update(reconciliation="resolved", evidence=evidence)
        return self.observe(row)

    def permit(self, row, *, deliberate=False, run_id=None):
        self.observe(row)
        state = row.get("recovery")
        if state is None:
            return not deliberate
        if run_id is not None and run_id != state["run_id"]:
            return False
        if row.get("stop_intent") or state["occupied"] or state["action"] != "retry":
            return False
        if not (deliberate or state["authorized"]):
            return False
        if target := state.get("result_update"):
            self.result_update = self.control.prepare_result_update(row["task_id"], target)
            if self.result_update is None:
                return False
        else:
            self.control.comment(
                row["task_id"],
                f"recovery-{state['run_id']}",
                "Verified previous attempt effects; do not repeat completed writes:\n"
                + state["evidence"],
            )
        state["authorized"] = True
        return True

    def resume(self, row):
        task_id = row["task_id"]
        if self.result_update and self.control.observe(task_id)["state"] == "result":
            return self.control.retry_result(task_id)
        return self.control.resume(task_id)


def reconcile(owner, source_id, **receipt):
    """Persist a trusted adapter receipt under the same locks as owner ticks."""
    with owner.store.locked() as db:
        # Run again keeps the stopped run's row beside the new one: act on the current run.
        rows = [r for r in owner._rows(db) if r["expected"]["id"] == source_id]
        row = next((r for r in rows if not r.get("storage_key")), rows[-1] if rows else None)
        if row is None:
            raise ValueError("not delegated")
        with owner.admission.serialized() as conn:
            row = owner._observe(db, row, conn)
            if row.get("guard", {}).get("status") != "active":
                raise ValueError("source does not authorize recovery")
            Recovery(owner.control_factory(conn, owner.admission.kb)).reconcile(row, **receipt)
            return owner._save(db, row)


def retry_result(owner, db, row, conn, run_id):
    """Retry a result Accept refused for good: the same chat is asked for one that covers its
    newest message (a new chat if it was deleted). Only while that result is still the card's."""
    control = owner.control_factory(conn, owner.admission.kb)
    observed = control.observe(row["task_id"])
    if (row.get("guard", {}).get("status") != "active" or row.get("stop_intent")
            or observed["state"] != "result" or result_run(observed) != run_id
            or not control.retry_result(row["task_id"])):
        return False
    row["status"] = "ready"
    row.pop("accept_refused", None)
    owner._save(db, row)
    return True
