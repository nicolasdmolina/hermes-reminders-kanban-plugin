"""Temporary proof lists. Serialize proof owners across worktrees on this Mac."""

import argparse
import fcntl
import json
import os
import signal
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from . import helper

TITLES = ("RK Test", "RK Test 2")
LEASE_DIR = Path.home() / "Library/Caches/reminders-kanban/test-lists"
POLL = 3  # seconds between looks at a busy lease


def lifecycle(action, owner=None, wait=0):
    """Set up or tear down the lists for ``owner``. Setup waits up to ``wait`` seconds for
    another live owner to finish; then, like teardown, it refuses."""
    owner = os.getpid() if owner is None else owner
    LEASE_DIR.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + (wait if action == "setup" else 0)
    told = False
    while True:
        with (LEASE_DIR / "lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            holder = _holder(owner)
            if holder is None:
                return _run(action, owner, wait)
        # The lock is released while waiting, so the owner can tear down.
        left = deadline - time.monotonic()
        if left <= 0:
            raise RuntimeError(f"Temporary Reminders lists are in use by process {holder}")
        if not told:  # on stdout: a refusal stays the only thing on stderr
            print(f"Waiting up to {wait:g} s: temporary Reminders lists are in use by process "
                  f"{holder}", flush=True)
            told = True
        time.sleep(min(POLL, left))
        _still_waiting(owner)


def _still_waiting(owner):
    """A proof stopped while it waited gets nothing set up, and its wait ends."""
    if not _alive(owner):
        raise RuntimeError(f"Process {owner} stopped while waiting for the lists")


def _holder(owner):
    """The live process other than ``owner`` that holds the lease, or None."""
    lease = LEASE_DIR / "owner.json"
    previous = json.loads(lease.read_text()) if lease.exists() else None
    if previous is None or previous == owner or not _alive(previous):
        return None
    return previous


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _run(action, owner, wait=0):
    lease = LEASE_DIR / "owner.json"
    if action == "setup":
        # Probe permission before any write. Record ownership before setup for crash recovery.
        helper.run("lists")
        if wait > 0:  # under the lock, before any write: its proof may have stopped meanwhile
            _still_waiting(owner)
        lease.write_text(json.dumps(owner))
    result = helper.run("test-lists", action=action)
    if action == "teardown":
        lease.unlink(missing_ok=True)
    return result


@contextmanager
def proof_lists(wait=None):
    """Hold the lists for the whole proof. ``wait``: seconds to wait for another proof's lease
    (default ``RK_TEST_LIST_WAIT``, else 0). Only lists this proof set up are torn down."""
    inherited = os.environ.get("RK_TEST_LIST_OWNER")
    owner = int(inherited) if inherited else os.getpid()
    wait = float(os.environ.get("RK_TEST_LIST_WAIT") or 0) if wait is None else wait
    with _stopped_by_signals():
        lifecycle("setup", owner, wait)
        try:
            yield
        finally:
            if not inherited:
                lifecycle("teardown", owner)


@contextmanager
def _stopped_by_signals():
    """A kill or a closed terminal stops the proof the way Ctrl-C does, so teardown runs."""
    replaced = {}
    if threading.current_thread() is threading.main_thread():
        for signum in (signal.SIGTERM, signal.SIGHUP):
            if signal.getsignal(signum) == signal.SIG_DFL:
                replaced[signum] = signal.signal(signum, _interrupt)
    try:
        yield
    finally:
        for signum, handler in replaced.items():
            signal.signal(signum, handler)


def _interrupt(signum, frame):
    raise KeyboardInterrupt(signal.Signals(signum).name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["setup", "teardown"])
    parser.add_argument("--owner", type=int, required=True, help="PID of the owning proof process")
    parser.add_argument("--wait", type=float, default=0, metavar="SECONDS",
                        help="setup only: wait this long for another live owner (default 0)")
    args = parser.parse_args()
    lifecycle(args.action, args.owner, args.wait)
