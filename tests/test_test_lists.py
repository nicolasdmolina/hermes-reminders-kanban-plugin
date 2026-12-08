import importlib.util
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from reminders_kanban.reminders import test_lists


@pytest.fixture
def calls(tmp_path, monkeypatch):
    monkeypatch.setattr(test_lists, "LEASE_DIR", tmp_path)
    monkeypatch.setattr(test_lists, "POLL", 0.01)
    for name in ("RK_TEST_LIST_OWNER", "RK_TEST_LIST_WAIT"):  # a proof running this suite
        monkeypatch.delenv(name, raising=False)
    calls = []
    monkeypatch.setattr(test_lists.helper, "run", lambda op, **kw: calls.append((op, kw)))
    return calls


def test_setup_and_teardown_even_after_failed_proof(calls):
    with pytest.raises(ValueError), test_lists.proof_lists():
        raise ValueError("proof failed")
    assert calls == [("lists", {}), ("test-lists", {"action": "setup"}),
                     ("test-lists", {"action": "teardown"})]
    assert not (test_lists.LEASE_DIR / "owner.json").exists()


def test_live_owner_blocks_setup_and_teardown(calls, monkeypatch):
    (test_lists.LEASE_DIR / "owner.json").write_text("123")
    monkeypatch.setattr(os, "kill", lambda *args: None)
    for action in ("setup", "teardown"):
        with pytest.raises(RuntimeError, match="in use"):
            test_lists.lifecycle(action, owner=456)
    assert calls == []


def test_crashed_owner_can_be_reused(calls, monkeypatch):
    (test_lists.LEASE_DIR / "owner.json").write_text("123")

    def dead(*args):
        raise ProcessLookupError

    monkeypatch.setattr(os, "kill", dead)
    with test_lists.proof_lists():
        pass
    assert calls[-1] == ("test-lists", {"action": "teardown"})


def test_refused_teardown_keeps_lease(calls, monkeypatch):
    test_lists.lifecycle("setup")

    def refuse(*args, **kwargs):
        raise test_lists.helper.HelperError("bad_request", "non-fixture")

    monkeypatch.setattr(test_lists.helper, "run", refuse)
    with pytest.raises(test_lists.helper.HelperError):
        test_lists.lifecycle("teardown")
    assert (test_lists.LEASE_DIR / "owner.json").exists()


def test_native_fixture_policy(tmp_path):
    import shutil
    import subprocess

    swift = shutil.which("swift")
    if swift is None:
        pytest.skip("Swift toolchain unavailable")
    policy = test_lists.helper.HELPER_SOURCE / "TestListPolicy.swift"
    script = tmp_path / "policy.swift"
    script.write_text(policy.read_text() + '''
assert(testListTitles == ["RK Test", "RK Test 2"])
for title in ["[RK-TL] fixture", "[RK-02]", "[RK-31] completed fixture"] {
    assert(isTestFixtureTitle(title))
}
for title in ["", "Shopping", "[RK-] fake", "[RK-TL]suffix", "prefix [RK-TL] fixture"] {
    assert(!isTestFixtureTitle(title))
}
''')
    subprocess.run([swift, str(script)], check=True, capture_output=True, timeout=60)


def test_nested_proof_leaves_teardown_to_parent(calls, monkeypatch):
    monkeypatch.setenv("RK_TEST_LIST_OWNER", str(os.getpid()))
    with test_lists.proof_lists():
        pass
    assert calls == [("lists", {}), ("test-lists", {"action": "setup"})]
    assert (test_lists.LEASE_DIR / "owner.json").exists()


def owner_alive_for(monkeypatch, looks):
    """Process 123 holds the lease and stays alive for ``looks`` liveness checks."""
    (test_lists.LEASE_DIR / "owner.json").write_text("123")
    seen = []

    def kill(pid, sig):
        if pid != 123:
            return  # the waiting proof itself
        seen.append(pid)
        if len(seen) > looks:
            raise ProcessLookupError

    monkeypatch.setattr(os, "kill", kill)
    return seen


def test_setup_waits_for_a_live_owner_to_finish(calls, monkeypatch, capsys):
    seen = owner_alive_for(monkeypatch, looks=3)
    test_lists.lifecycle("setup", owner=456, wait=5)
    assert len(seen) == 4
    assert calls == [("lists", {}), ("test-lists", {"action": "setup"})]
    assert (test_lists.LEASE_DIR / "owner.json").read_text() == "456"
    assert capsys.readouterr().out.count("in use by process 123") == 1  # said while it waited


def test_a_wait_gives_up_at_its_deadline_without_touching_reminders(calls, monkeypatch):
    owner_alive_for(monkeypatch, looks=10**6)
    started = time.monotonic()
    with pytest.raises(RuntimeError, match="in use by process 123"):
        test_lists.lifecycle("setup", owner=456, wait=0.2)
    assert 0.2 <= time.monotonic() - started < 5
    assert calls == []
    assert (test_lists.LEASE_DIR / "owner.json").read_text() == "123"


@pytest.mark.parametrize("killed", ["waiting for the lock", "between looks", "during the probe"])
def test_a_wait_ends_when_its_own_proof_is_gone(calls, monkeypatch, killed):
    """A proof killed while it waits (its waiting setup lives on) gets no lists set up,
    even when the lists come free at that moment."""
    (test_lists.LEASE_DIR / "owner.json").write_text("123")
    gone, looks = {123} if killed == "during the probe" else set(), []

    def kill(pid, sig):
        if pid in gone:
            raise ProcessLookupError

    def flock(handle, op):
        looks.append(op)
        if len(looks) == {"waiting for the lock": 1, "between looks": 2}.get(killed):
            gone.update({123, 456})  # 123 let go while 456 was killed

    def probe(op, **kw):
        calls.append((op, kw))
        if killed == "during the probe":
            gone.add(456)

    monkeypatch.setattr(os, "kill", kill)
    monkeypatch.setattr(test_lists.fcntl, "flock", flock)
    monkeypatch.setattr(test_lists.helper, "run", probe)
    with pytest.raises(RuntimeError, match="Process 456 stopped"):
        test_lists.lifecycle("setup", owner=456, wait=5)
    assert calls == [("lists", {})]  # only the read-only probe: nothing set up
    assert (test_lists.LEASE_DIR / "owner.json").read_text() == "123"  # nor the lease taken


def test_a_wait_ends_at_the_next_look_when_its_proof_is_gone(calls, monkeypatch):
    """While the lists stay busy, a killed proof's wait stops at once, not at its deadline."""
    (test_lists.LEASE_DIR / "owner.json").write_text("123")

    def kill(pid, sig):
        if pid == 456:
            raise ProcessLookupError  # the waiting proof was killed; 123 holds on

    monkeypatch.setattr(os, "kill", kill)
    with pytest.raises(RuntimeError, match="Process 456 stopped"):
        test_lists.lifecycle("setup", owner=456, wait=5)
    assert calls == []


def test_teardown_never_waits_for_another_owner(calls, monkeypatch):
    seen = owner_alive_for(monkeypatch, looks=10**6)
    with pytest.raises(RuntimeError, match="in use"):
        test_lists.lifecycle("teardown", owner=456, wait=5)
    assert len(seen) == 1 and calls == []


def test_proof_lists_takes_its_wait_from_the_environment(calls, monkeypatch):
    owner_alive_for(monkeypatch, looks=2)
    monkeypatch.setenv("RK_TEST_LIST_WAIT", "5")
    with test_lists.proof_lists():
        pass
    assert calls[-1] == ("test-lists", {"action": "teardown"})


def test_a_setup_that_fails_tears_nothing_down(calls, monkeypatch):
    """Teardown deletes every list with the two titles, so a proof that never set its lists up
    must not run it: they may be a crashed run's lists, waiting for the next proof to reuse."""
    def denied(op, **kw):
        calls.append((op, kw))
        raise test_lists.helper.HelperError("access_denied", "no access")

    monkeypatch.setattr(test_lists.helper, "run", denied)
    with pytest.raises(test_lists.helper.HelperError), test_lists.proof_lists():
        pass
    assert calls == [("lists", {})]


def test_a_kill_still_tears_the_lists_down(calls):
    before = signal.getsignal(signal.SIGTERM)
    with pytest.raises(KeyboardInterrupt), test_lists.proof_lists():
        os.kill(os.getpid(), signal.SIGTERM)
        time.sleep(5)  # interrupted at once
    assert calls[-1] == ("test-lists", {"action": "teardown"})
    assert signal.getsignal(signal.SIGTERM) == before


def test_run_passes_a_kill_to_its_stage_and_stops(tmp_path):
    spec = importlib.util.spec_from_file_location(
        "run_stages", Path(__file__).resolve().parents[1] / "scripts/test-lists/run.py")
    run = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(run)
    heard = tmp_path / "heard"
    child = ("import signal, sys, time\n"
             "signal.signal(signal.SIGTERM, lambda *a: ("
             f"open({str(heard)!r}, 'w').write('stopped'), sys.exit(3)))\n"
             f"open({str(tmp_path / 'ready')!r}, 'w').close()\n"
             "time.sleep(30)\n")
    default = signal.getsignal(signal.SIGTERM)

    def kill_when_ready():
        while not (tmp_path / "ready").exists() or signal.getsignal(signal.SIGTERM) == default:
            time.sleep(0.01)
        os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=kill_when_ready, daemon=True).start()
    with pytest.raises(KeyboardInterrupt):
        run.stage([sys.executable, "-c", child], dict(os.environ))
    assert heard.read_text() == "stopped"  # it stopped cleanly before the lists go
    assert signal.getsignal(signal.SIGTERM) == default
    with pytest.raises(subprocess.CalledProcessError):
        run.stage([sys.executable, "-c", "raise SystemExit(2)"], dict(os.environ))
