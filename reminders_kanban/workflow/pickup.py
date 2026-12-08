import hashlib
import json
from contextlib import contextmanager
from uuid import UUID

from reminders_kanban.links import Links
from reminders_kanban.store import CompletionStore

SCHEMA = """
    CREATE TABLE IF NOT EXISTS pickup_state (id INTEGER PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pickup_operations (id TEXT PRIMARY KEY, record TEXT);
    CREATE TABLE IF NOT EXISTS pickup_guard (digest TEXT PRIMARY KEY);
"""
MAX_DIGESTS = 2048
MAX_ID_BYTES = 1024
# These gates stop new pickup while the original issuer can still answer in its own chat.
ISSUER_MAY_REPLY = {"switch_pending", "pickup_on_other_mac"}


class Refusal(Exception):
    def __init__(self, reason, status="conflict"):
        super().__init__(reason)
        self.answer = dict(status=status, reason=reason)


def uuid(value):
    try:
        parsed = UUID(value) if isinstance(value, str) else None
    except ValueError:
        parsed = None
    if not parsed or not parsed.int or str(parsed) != value:
        raise Refusal("invalid_identity")
    return value


def participant(value):
    if not isinstance(value, dict) or set(value) != {"install", "mac"}:
        raise Refusal("invalid_identity")
    uuid(value["install"])
    mac = value["mac"]
    if (not isinstance(mac, str) or not mac.strip() or len(mac.encode()) > 256
            or not mac.isprintable()):
        raise Refusal("invalid_identity")
    return value


def me(owner):
    try:
        install = owner.install
    except ValueError as exc:
        raise Refusal("ambiguous_install", "setup_required") from exc
    return participant(dict(install=install, mac=owner.mac))


def delegation_store(home):
    return CompletionStore(home / "reminders-kanban/delegation.sqlite3")


def state(db):
    row = db.execute("SELECT state FROM pickup_state WHERE id=1").fetchone()
    return json.loads(row[0]) if row else dict(revision=0, peer=None, owner=None, pending=None)


def save(db, current):
    db.execute("INSERT OR REPLACE INTO pickup_state VALUES (1, ?)", (json.dumps(current),))


def changed(db, current):
    current["revision"] += 1
    save(db, current)


def bound(owner, current):
    if current.get("me") and (current["me"] != me(owner) or current["profile"] != owner.profile):
        raise Refusal("install_changed", "setup_required")
    if current.get("key_hash"):
        try:
            with (owner.home / "reminders-kanban/pickup-signing.key").open("rb") as key:
                actual = hashlib.sha256(key.read(33)).hexdigest()
        except OSError as exc:
            raise Refusal("install_changed", "setup_required") from exc
        if actual != current["key_hash"]:
            raise Refusal("install_changed", "setup_required")


def legacy(db):
    current = state(db)
    if current["peer"] or current["pending"]:
        raise Refusal("paired_power_required")
    return current


def standalone_settings(db, home, ownership):
    current = state(db)
    if current["pending"]:
        raise Refusal("switch_pending")
    if current["peer"]:
        raise Refusal("paired_settings_required")
    if ownership is None:
        return
    if (not isinstance(ownership, dict) or set(ownership) != {"install", "revision"}
            or type(ownership["revision"]) is not int):
        raise Refusal("invalid_request")
    if uuid(ownership["install"]) != Links(home).owner_id():
        raise Refusal("wrong_install")
    if ownership["revision"] != current["revision"]:
        raise Refusal("stale_revision")


def set_power(db, owner, enabled):
    db.execute("INSERT INTO activation(id, board, enabled) VALUES(1, ?, ?) "
               "ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled",
               (owner.admission.board, int(enabled)))


@contextmanager
def drained(owner):
    occurrences = CompletionStore(owner.home / "reminders-kanban/current-occurrences.sqlite3")
    with occurrences.locked() as recurring, owner.store.locked() as db:
        yield db, recurring


def identity(source):
    if not isinstance(source, dict):
        raise Refusal("missing_identity", "setup_required")
    for field in ("id", "calendarId", "externalId"):
        value = source.get(field)
        if not isinstance(value, str) or not value.strip():
            raise Refusal("missing_identity", "setup_required")
        if len(value.encode()) > MAX_ID_BYTES:
            raise Refusal("identity_too_large", "setup_required")
    # Only the veto can cross Macs. No caller can turn this digest into a write target.
    return hashlib.sha256(source["externalId"].encode()).hexdigest()


def upgrade_import(db):
    """Recover provable in-flight holds from before preparations recorded their origin."""
    current = state(db)
    old = current.pop("import_held", None)
    if old is None:
        return
    pins = [p for p in old if p[2]]
    for item, calendar, digest in pins:
        entry = db.execute("SELECT state FROM delegated WHERE source=?", (item,)).fetchone()
        if not entry:
            continue
        row = json.loads(entry[0])
        if "handoff_import" in row or row["status"] not in {
            "preparing", "preparation_attention", "ready", "paused", "waiting_source"
        }:
            continue
        source = row["expected"]
        try:
            matched = (source["id"] == item and source["calendarId"] == calendar
                       and identity(source) == digest)
        except (KeyError, Refusal):
            matched = False
        if matched:
            row["handoff_import"] = True
            db.execute("UPDATE delegated SET state=? WHERE source=?", (json.dumps(row), item))
    current["import_candidates"] = pins
    save(db, current)
    db.commit()


def export(owner, db, recurring):
    identities, local_ids = {}, {}
    tasks = set()
    for journal in (db, recurring):
        if not journal.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                               "AND name='delegated'").fetchone():
            continue
        for raw, in journal.execute("SELECT state FROM delegated"):
            row = json.loads(raw)
            if row.get("task_id"):
                tasks.add(row["task_id"])
            snapshots = [row.get("expected")]
            if row.get("source") is not None:
                snapshots.append(row["source"])
            successor = (row.get("completion") or {}).get("successor")
            if successor is not None:
                snapshots.append(successor)
            for source in snapshots:
                digest = identity(source)
                item = source["id"]
                if (identities.setdefault(digest, item) != item
                        or local_ids.setdefault(item, digest) != digest):
                    raise Refusal("ambiguous_identity", "setup_required")
            if len(identities) > MAX_DIGESTS:
                raise Refusal("guard_too_large", "setup_required")
    with owner.admission.reading() as work:
        if any(task not in tasks for task, in work.execute("SELECT task_id FROM rk_admission")):
            raise Refusal("missing_identity", "setup_required")
    return sorted(identities)


def install_guard(db, digests):
    # The pair is permanent. Never forget a digest because a restored peer omitted a row.
    db.executemany("INSERT OR IGNORE INTO pickup_guard VALUES (?)", ((d,) for d in digests))


def guard(db, owner, source=None):
    """Require authority for new pickup work or settings and return its current generation."""
    current = state(db)
    if current["peer"] or current["pending"]:
        bound(owner, current)
    if current["pending"]:
        raise Refusal("switch_pending")
    if current["peer"]:
        if current["owner"] != current["me"]:
            raise Refusal("pickup_on_other_mac")
        if source is not None:
            digest = identity(source)
            if db.execute("SELECT 1 FROM pickup_guard WHERE digest=?", (digest,)).fetchone():
                raise Refusal("previously_owned")
    return current
