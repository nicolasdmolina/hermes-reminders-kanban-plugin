"""Attempt-scoped recovery. Evidence enters only through the trusted owner API."""


def result_run(observation):
    """The run whose result is on the card: the newest one that handed back for review."""
    return next((r.get("id") for r in reversed(observation.get("runs") or [])
                 if r.get("outcome") == "review_requested"), None)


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
        if found is None:
            return None
        run, cause = found
        state = row.get("recovery")
        if not state or state["run_id"] != run["id"]:
            state = dict(
                run_id=run["id"],
                cause=cause,
                reconciliation="required",
                evidence=None,
                # Kept so the row's shape stays the same for the board; nothing sets them now.
                access_repaired=False,
                authorized=False,
                next_check_at=None,
            )
        # A row saved before 0.1.0-beta.3 may still carry a cause the store no longer reports.
        state = dict(state, cause=cause, access_repaired=False, next_check_at=None)
        state["occupied"] = observed.get(
            "host_status"
        ) == "running" or not self.control._workers_stopped(row["task_id"])
        state.update(column="Needs you",
                     action="retry" if state["reconciliation"] == "resolved" else "reconcile")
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
        if state["occupied"] or state["reconciliation"] != "resolved":
            return False
        if not (deliberate or state["authorized"]):
            return False
        self.control.comment(
            row["task_id"],
            f"recovery-{state['run_id']}",
            "Verified previous attempt effects; do not repeat completed writes:\n"
            + state["evidence"],
        )
        state["authorized"] = True
        return True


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
