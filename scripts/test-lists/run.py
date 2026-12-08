"""Run a multi-process proof under one temporary-list lifecycle. Separate commands with :::."""

import os
import signal
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from reminders_kanban.reminders.test_lists import proof_lists  # noqa: E402


def commands(arguments):
    result = [[]]
    for argument in arguments:
        if argument == ":::":
            result.append([])
        else:
            result[-1].append(argument)
    if any(not command for command in result):
        raise ValueError("Provide commands separated by :::")
    return result


def stage(command, env):
    """Run one stage. A kill or a closed terminal is passed on to it, so it stops cleanly
    before the lists are torn down; the run then stops too."""
    child = subprocess.Popen(command, env=env)
    stopped = []

    def forward(signum, frame):
        stopped.append(signum)
        child.send_signal(signum)

    previous = {signum: signal.signal(signum, forward)
                for signum in (signal.SIGTERM, signal.SIGHUP)}
    try:
        code = child.wait()
    except BaseException:  # Ctrl-C: a short grace, then the kill subprocess.run gives it
        child.kill()
        child.wait()
        raise
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    if stopped:
        raise KeyboardInterrupt(signal.Signals(stopped[0]).name)
    if code:
        raise subprocess.CalledProcessError(code, command)


if __name__ == "__main__":
    sequence = commands(sys.argv[1:])
    with proof_lists():
        owner = os.environ.get("RK_TEST_LIST_OWNER", str(os.getpid()))
        env = dict(os.environ, RK_TEST_LIST_OWNER=owner)
        for command in sequence:
            stage(command, env)
