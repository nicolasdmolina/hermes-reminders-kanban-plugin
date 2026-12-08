"""The two-party pickup journal. The authenticated Desktop relays only its signed next step."""

import hashlib
import json
import os
import re
import sqlite3
import time
from collections import Counter

from reminders_kanban.agent_settings import Unreadable
from reminders_kanban.execution import UnsupportedControl
from reminders_kanban.execution.chat import ChatUnavailable
from reminders_kanban.links import origin_error
from reminders_kanban.links.setup import atomic
from reminders_kanban.reminders.helper import HelperError
from reminders_kanban.workflow import pickup, pickup_settings
from reminders_kanban.workflow.pickup import Refusal

PREFLIGHT_SECONDS = 300
MAX_MESSAGE = 256 * 1024
HEX_DIGEST = re.compile("[0-9a-f]{64}")
DONE = {"status": "ok", "next": None}


def require(condition, reason="invalid_request", status="conflict"):
    if not condition:
        raise Refusal(reason, status)


def fields(value, *names):
    require(isinstance(value, dict) and set(value) == set(names))


def revision(value):
    require(type(value) is int and 0 <= value < 2**53, "invalid_revision")
    return value


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def signed(key, kind, **data):
    body = dict(data, protocol=1, kind=kind, key=key.public_key().public_bytes_raw().hex())
    return dict(body=body, signature=key.sign(encoded(body)).hex())


def verified(envelope, kind, key=None):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    try:
        body = envelope["body"]
        require(body["protocol"] == 1 and body["kind"] == kind
                and (key is None or body["key"] == key), "invalid_receipt")
        signer = Ed25519PublicKey.from_public_bytes(bytes.fromhex(body["key"]))
        signer.verify(bytes.fromhex(envelope["signature"]), encoded(body))
        return body
    except (InvalidSignature, ValueError, TypeError, KeyError) as exc:
        raise Refusal("invalid_receipt") from exc


def signer(owner, state):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    path = owner.home / "reminders-kanban/pickup-signing.key"
    if not path.exists():
        require("key" not in state, "install_changed", "setup_required")
        atomic(path, Ed25519PrivateKey.generate().private_bytes_raw())
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    try:
        key = Ed25519PrivateKey.from_private_bytes(path.read_bytes())
    except ValueError as exc:
        raise Refusal("install_changed", "setup_required") from exc
    public = key.public_key().public_bytes_raw().hex()
    require(state.get("key", public) == public, "install_changed", "setup_required")
    state.update(key=public, key_hash=hashlib.sha256(key.private_bytes_raw()).hexdigest(),
                 me=pickup.me(owner), profile=owner.profile)
    return key


def readiness(owner, *, live, candidates=False):
    selected = owner._selected()
    if not selected:
        return "select_lists"
    if not owner.write_link or (not owner.local_mode and origin_error(owner.origin)):
        return "task_link_setup_required"
    if not live:
        return None
    try:
        if (owner.link_setup and not owner.local_mode
                and owner.link_setup.readiness()["status"] != "ready"):
            return "task_link_setup_required"
        try:
            selected = owner.writable_selection()
        except ValueError:
            return "list_unavailable"
        if candidates:
            sources, eligible = owner.pickup_sources(selected)
            counts = {field: Counter(s[field] for s in sources if not s["completed"]
                                     and isinstance(s.get(field), str))
                      for field in ("id", "externalId")}
            for source in eligible:
                pickup.identity(source)
                if any(counts[field][source[field]] > 1 for field in counts):
                    return "ambiguous_identity"
        else:
            owner.pickup_lists(selected)
        owner.admission.observe()
        runner = getattr(owner.admission, "runner", None)
        if runner and runner.chats.approval_gap():
            return "owner_configuration"
    except Unreadable:
        return "pickup_lists_unreadable"
    except Refusal as exc:
        return exc.answer["reason"]
    except HelperError as exc:
        return "reminders_access_denied" if exc.code == "access_denied" else "reminders_unavailable"
    except (UnsupportedControl, ChatUnavailable):
        return "owner_configuration"
    return None


def ready(reason):
    if reason:
        raise Refusal(reason, "unavailable" if reason == "reminders_unavailable"
                      else "setup_required")


def next_step(install, step, operation, envelope):
    return dict(status="ok", next=dict(install=install, params=dict(
        step=step, at=install, id=operation, receipt=envelope)))


def record(db, op):
    row = db.execute("SELECT record FROM pickup_operations WHERE id=?", (op,)).fetchone()
    if row and row[0] is None:
        raise Refusal("stale_operation")
    return json.loads(row[0]) if row else None


def persist(db, state, op, data, *, new=False):
    if new:
        # Old IDs stay consumed. Only the current exchange needs its relay messages on disk.
        db.execute("UPDATE pickup_operations SET record=NULL WHERE record IS NOT NULL")
    db.execute("INSERT OR REPLACE INTO pickup_operations VALUES (?,?)", (op, json.dumps(data)))
    pickup.changed(db, state)
    db.commit()
    return data["reply"]


def pending(state, op, peer, target):
    state.update(peer=peer, pending=dict(id=op, to=target))


def power_state(owner, db, state, enabled):
    pickup.set_power(db, owner, enabled)
    state["import_due"] = enabled
    state.pop("import_held", None)
    state.pop("import_candidates", None)
    state.pop("import_retry_after", None)


def valid_guard(values):
    require(isinstance(values, list) and len(values) <= pickup.MAX_DIGESTS,
            "guard_too_large", "setup_required")
    require(all(isinstance(d, str) and HEX_DIGEST.fullmatch(d) for d in values)
            and values == sorted(set(values)), "invalid_receipt")
    return values


class Handoff:
    def __init__(self, owner):
        self.owner = owner

    def active(self, db):
        try:
            return self.owner._active(db)
        except ValueError as exc:
            raise Refusal("owner_board_unavailable", "setup_required") from exc

    def status(self, db, state, reason):
        return dict(status="ok", protocol=1, me=pickup.me(self.owner), peer=state["peer"],
                    owner=state["owner"], enabled=self.active(db),
                    revision=state["revision"], pending=state["pending"],
                    ready=reason is None, reason=reason)

    def call(self, method, params):
        try:
            require(isinstance(params, dict) and len(encoded(params)) <= MAX_MESSAGE)
            params = dict(params)
            profile = params.pop("profile", self.owner.profile)
            require(profile == self.owner.profile, "wrong_profile")
            if method == "status":
                preflight = params.pop("preflight", False)
                require(not params and type(preflight) is bool)
                return self.inspect(preflight)
            require(params.get("at") == pickup.me(self.owner)["install"], "wrong_install")
            if method in pickup_settings.FIELDS:
                fields(params, "at", *pickup_settings.FIELDS[method])
                if "revision" in params:
                    revision(params["revision"])
                return pickup_settings.call(self.owner, method, params)
            if method == "power":
                fields(params, "at", "revision", "enabled")
                revision(params["revision"])
                require(type(params["enabled"]) is bool)
                return self.power(params)
            require(method == "switch")
            return self.switch(params)
        except Refusal as exc:
            return exc.answer
        except ImportError:
            return dict(status="unavailable", reason="protocol_unavailable")
        except (sqlite3.Error, OSError):
            return dict(status="unavailable", reason="store_unavailable")
        except (ValueError, TypeError, KeyError, RecursionError):
            return dict(status="conflict", reason="invalid_request")

    def inspect(self, preflight):
        owner = self.owner
        reason = readiness(owner, live=preflight, candidates=preflight)
        if not preflight:
            with owner.store.connection() as db:
                db.execute("BEGIN")
                state = pickup.state(db)
                pickup.bound(owner, state)
                return self.status(db, state, reason)
        with pickup.drained(owner) as (db, recurring):
            state = pickup.state(db)
            pickup.bound(owner, state)
            key = signer(owner, state)
            try:
                pickup.export(owner, db, recurring)
                guard_error = None
            except Refusal as exc:
                guard_error = exc.answer["reason"]
            view = self.status(db, state, guard_error or reason)
            state["checked"] = dict(at=int(time.time()), lists=owner._selected(), reason=reason)
            pickup.save(db, state)
            db.commit()
            view["proof"] = signed(key, "preflight", profile=owner.profile, issued=int(time.time()),
                                   guard_error=guard_error, peer_key=state.get("peer_key"),
                                   **{k: view[k] for k in ("me", "peer", "owner", "enabled",
                                                           "revision", "pending", "reason")})
            return view

    def power(self, params):
        owner = self.owner
        with owner.store.connection() as db:
            pickup.guard(db, owner)
            require(pickup.state(db)["revision"] == params["revision"], "stale_revision")
        reason = readiness(owner, live=True, candidates=True) if params["enabled"] else None
        with pickup.drained(owner) as (db, _):
            state = pickup.state(db)
            pickup.guard(db, owner)
            require(state["revision"] == params["revision"], "stale_revision")
            if self.active(db) != params["enabled"]:
                ready(reason)
                power_state(owner, db, state, params["enabled"])
                pickup.changed(db, state)
                db.commit()
        return self.inspect(False)

    def switch(self, params):
        owner = self.owner
        op = pickup.uuid(params.get("id"))
        step = params.get("step")
        if step == "resume":
            fields(params, "at", "step", "id")
            with owner.store.connection() as db:
                db.execute("BEGIN")
                pickup.bound(owner, pickup.state(db))
                saved = record(db, op)
                require(saved and saved["coord"] == params["at"], "unknown_operation")
                return saved["reply"]
        if step == "begin":
            require("peer_proof" in params, "unsupported_peer", "setup_required")
            fields(params, "step", "at", "id", "to", "enabled", "revision", "peer_revision",
                   "peer", "peer_proof")
            peer = pickup.participant(params["peer"])
            require(params["at"] < peer["install"], "wrong_coordinator")
            require(params["to"] in (params["at"], peer["install"]), "wrong_install")
            revision(params["revision"])
            revision(params["peer_revision"])
            require(type(params["enabled"]) is bool)
        else:
            require(step in ("apply", "finish"))
            fields(params, "at", "step", "id", "receipt")
            fields(params["receipt"], "body", "signature")
            require(isinstance(params["receipt"]["body"], dict))
        # Never hold lifecycle locks across the existing task-link readiness probe. The
        # addressed target also checks readiness on its own offer/commit before a new start.
        receipt = params.get("receipt", {}).get("body", {})
        target = params.get("to") if step == "begin" else receipt.get("to")
        reason = None
        if target == params["at"]:
            with owner.store.connection() as db:
                checked = pickup.state(db).get("checked", {})
                previous = record(db, op)
            # Replies already on disk need neither Reminders nor the link probe. A fresh
            # preflight scanned Ready candidates; after a long interruption check them again.
            if previous is None or (receipt.get("kind"), previous["stage"]) in (
                    ("commit", "applied"), ("committed", "committing")):
                fresh = (0 <= time.time() - checked.get("at", 0) <= PREFLIGHT_SECONDS
                         and checked.get("lists") == owner._selected() and not checked["reason"])
                reason = readiness(owner, live=True, candidates=not fresh)
        with pickup.drained(owner) as (db, recurring):
            state = pickup.state(db)
            pickup.bound(owner, state)
            saved = record(db, op)
            if step == "begin":
                return self.begin(db, recurring, state, saved, params, reason)
            if step == "apply" and receipt.get("kind") == "offer":
                return self.offer(db, recurring, state, saved, params, reason)
            return self.advance(db, state, saved, params, reason)

    def begin(self, db, recurring, state, saved, params, reason):
        owner = self.owner
        op, coord, peer = params["id"], pickup.me(owner), params["peer"]
        # The attestation may be freshly issued on a retry of the same user's request.
        request = digest({k: v for k, v in params.items() if k != "peer_proof"})
        proof = verified(params["peer_proof"], "preflight", state.get("peer_key"))
        require(proof["me"] == peer and proof["profile"] == owner.profile, "wrong_peer")
        if saved:
            require(saved.get("request") == request and saved["peer_key"] == proof["key"],
                    "operation_mismatch")
            return saved["reply"]
        require(not state["pending"] and not proof["pending"], "switch_pending")
        require(state["revision"] == params["revision"] and proof["revision"]
                == params["peer_revision"], "stale_revision")
        require(abs(time.time() - proof["issued"]) <= PREFLIGHT_SECONDS, "stale_preflight")
        require((not state["peer"] and not proof["peer"]) or
                (state["peer"] == peer and proof["peer"] == coord
                 and proof["peer_key"] == state["key"]), "pair_mismatch")
        require(proof["owner"] == state["owner"], "pair_mismatch")
        enabled = self.active(db)
        require(params["enabled"] is (enabled or proof["enabled"]), "power_changed")
        ready(proof["guard_error"])
        target = coord if params["to"] == coord["install"] else peer
        ready(reason if target == coord else proof["reason"])
        key = signer(owner, state)
        offer = signed(key, "offer", id=op, profile=owner.profile, coord=coord, peer=peer,
                       to=target["install"], enabled=params["enabled"], coord_enabled=enabled,
                       revision=state["revision"], preflight=params["peer_proof"],
                       guard=pickup.export(owner, db, recurring))
        saved = dict(request=request, hash=digest(offer), coord=coord["install"],
                     peer_key=proof["key"], previous_peer=state["peer"], stage="offered",
                     enabled=params["enabled"],
                     reply=next_step(peer["install"], "apply", op, offer))
        pending(state, op, peer, target)
        return persist(db, state, op, saved, new=True)

    def offer(self, db, recurring, state, saved, params, reason):
        owner = self.owner
        op, local = params["id"], pickup.me(owner)
        envelope = params["receipt"]
        offer = verified(envelope, "offer", state.get("peer_key"))
        coord = pickup.participant(offer["coord"])
        require(offer["id"] == op and offer["peer"] == local, "operation_mismatch")
        require(offer["profile"] == owner.profile, "wrong_profile")
        require(coord["install"] < local["install"], "wrong_coordinator")
        require(offer["to"] in (local["install"], coord["install"]), "wrong_install")
        revision(offer["revision"])
        require(type(offer["enabled"]) is bool and type(offer["coord_enabled"]) is bool)
        offer_hash = digest(envelope)
        if saved:
            require(saved["hash"] == offer_hash, "operation_mismatch")
            return saved["reply"]
        key = signer(owner, state)
        proof = verified(offer["preflight"], "preflight", state["key"])
        require(proof["me"] == local and proof["profile"] == owner.profile, "wrong_peer")
        require(proof["peer"] is None or
                (proof["peer"] == coord and proof["peer_key"] == offer["key"]), "pair_mismatch")
        require(offer["enabled"] is (offer["coord_enabled"] or proof["enabled"]), "power_changed")
        valid_guard(offer["guard"])
        target = local if offer["to"] == local["install"] else coord
        data = dict(hash=offer_hash, coord=coord["install"], peer_key=offer["key"],
                    enabled=offer["enabled"])
        try:
            require(state["revision"] == proof["revision"], "stale_revision")
            require(not state["pending"], "switch_pending")
            require(state["peer"] == proof["peer"] and state["owner"] == proof["owner"],
                    "pair_mismatch")
            require(self.active(db) is proof["enabled"], "power_changed")
            ready(reason)
            outgoing = pickup.export(owner, db, recurring)
        except Refusal as exc:
            # A negative receipt certifies this offer can NEVER apply. On a same-revision
            # refusal consume the generation before returning it; later generations already
            # permanently reject this compare-and-swap. Neither participant rolls back alone.
            reject = signed(key, "refused", id=op, offer=offer_hash, error=exc.answer)
            reply = next_step(coord["install"], "finish", op, reject)
            if state["revision"] == proof["revision"] and not state["pending"]:
                return persist(db, state, op, dict(data, stage="refused", reply=reply), new=True)
            return reply
        ack = signed(key, "applied", id=op, offer=offer_hash, guard=outgoing)
        data.update(stage="applied", reply=next_step(coord["install"], "finish", op, ack))
        pending(state, op, coord, target)
        state["peer_key"] = offer["key"]
        pickup.install_guard(db, offer["guard"])
        return persist(db, state, op, data, new=True)

    def advance(self, db, state, saved, params, reason):
        op, local = params["id"], params["at"]
        require(saved is not None, "unknown_operation")
        kind = params["receipt"]["body"]["kind"]
        coordinator = saved["coord"] == local
        require((coordinator and params["step"] == "finish" and kind in
                 ("refused", "applied", "committed")) or
                (not coordinator and params["step"] == "apply" and kind == "commit"),
                "wrong_step")
        message = verified(params["receipt"], kind, saved["peer_key"])
        require(message["offer"] == saved["hash"] and message["id"] == op, "operation_mismatch")
        if saved["stage"] in ("done", "refused"):
            return saved["reply"]
        require(state["pending"] and state["pending"]["id"] == op, "operation_mismatch")
        target = state["pending"]["to"]
        if kind == "refused":
            require(saved["stage"] == "offered", "wrong_step")
            state.update(peer=saved["previous_peer"], pending=None)
            saved.update(stage="refused", reply=message["error"])
        elif kind == "applied":
            if saved["stage"] == "committing":
                return saved["reply"]
            require(saved["stage"] == "offered", "wrong_step")
            pickup.install_guard(db, valid_guard(message["guard"]))
            state["peer_key"] = saved["peer_key"]
            key = signer(self.owner, state)
            commit = signed(key, "commit", id=op, offer=saved["hash"], to=target["install"])
            saved.update(stage="committing",
                         reply=next_step(state["peer"]["install"], "apply", op, commit))
        else:
            require(saved["stage"] == ("committing" if coordinator else "applied"), "wrong_step")
            require(message["to"] == target["install"], "operation_mismatch")
            enabled = saved["enabled"] and target["install"] == local
            if enabled:
                ready(reason)
            state.update(owner=target, pending=None)
            power_state(self.owner, db, state, enabled)
            reply = DONE
            if not coordinator:
                ack = signed(signer(self.owner, state), "committed", id=op,
                             offer=saved["hash"], to=target["install"])
                reply = next_step(saved["coord"], "finish", op, ack)
            saved.update(stage="done", reply=reply)
        return persist(db, state, op, saved)
