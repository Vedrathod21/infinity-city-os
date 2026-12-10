"""Federation & interoperability.

Each city runs an independent CityNode. Nodes exchange SIGNED open-data bundles
(Ed25519) - no central authority is needed to verify a bundle; a peer only needs
the publisher's public key, obtained out of band. Also provides an Open311
(GeoReport v2) mapping so municipal systems can ingest problems.
"""
from __future__ import annotations

import json

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from .errors import AuthError, Conflict, ValidationError
from .service import CityNode, DONE

SCHEMA = "icos.bundle/1"


def _canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


class NodeIdentity:
    def __init__(self, private: Ed25519PrivateKey):
        self._sk = private

    @classmethod
    def generate(cls) -> "NodeIdentity":
        return cls(Ed25519PrivateKey.generate())

    @classmethod
    def from_seed_hex(cls, seed_hex: str) -> "NodeIdentity":
        return cls(Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex)))

    def seed_hex(self) -> str:
        return self._sk.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw,
                                      serialization.NoEncryption()).hex()

    def public_hex(self) -> str:
        return self._sk.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()

    def sign(self, data: bytes) -> str:
        return self._sk.sign(data).hex()


def export_bundle(node: CityNode, identity: NodeIdentity) -> dict:
    body = {
        "schema": SCHEMA,
        "node_id": node.node_id,
        "city": node.city,
        "issued_at": node.clock(),
        "audit_head": node.store.verify_chain(),
        "problems": [node.public_view(p) for p in node.list_problems(limit=100000)],
    }
    return {"body": body, "public_key": identity.public_hex(), "signature": identity.sign(_canonical(body))}


def verify_bundle(bundle: dict, trusted_keys: dict[str, str]) -> dict:
    """Return the verified body or raise. `trusted_keys` maps node_id -> public key hex."""
    try:
        body, sig, pub = bundle["body"], bundle["signature"], bundle["public_key"]
    except (KeyError, TypeError):
        raise ValidationError("bundle_malformed", "bundle_malformed")
    if body.get("schema") != SCHEMA:
        raise ValidationError("bundle_schema_unsupported", "bundle_schema_unsupported")
    node_id = body.get("node_id")
    if trusted_keys.get(node_id) != pub:
        raise AuthError("untrusted_node_key")
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(pub)).verify(bytes.fromhex(sig), _canonical(body))
    except (InvalidSignature, ValueError):
        raise AuthError("bad_bundle_signature")
    return body


def import_bundle(node: CityNode, bundle: dict, trusted_keys: dict[str, str]) -> dict:
    """Verify and store a peer city's public problems under the peer's namespace."""
    body = verify_bundle(bundle, trusted_keys)
    if body["node_id"] == node.node_id:
        raise Conflict("refusing to import own bundle", "self_import")
    with node.lock:
        st = node.store.one("SELECT last_issued_at FROM peer_state WHERE node_id=?", (body["node_id"],))
        if st and body["issued_at"] <= st["last_issued_at"]:
            raise Conflict("stale or replayed bundle", "stale_bundle")
        now = node.clock()
        for p in body["problems"]:
            node.store.exec("INSERT OR REPLACE INTO peer_problems VALUES(?,?,?,?,?)",
                            (body["node_id"], p["id"], json.dumps(p), body["issued_at"], now))
        node.store.exec("INSERT OR REPLACE INTO peer_state VALUES(?,?)", (body["node_id"], body["issued_at"]))
        node._event("federation", "bundle_imported", body["node_id"], {"n": len(body["problems"])})
    return {"node_id": body["node_id"], "imported": len(body["problems"])}


def peer_problems(node: CityNode, node_id: str | None = None):
    sql, par = "SELECT node_id, problem_id, payload FROM peer_problems", ()
    if node_id:
        sql, par = sql + " WHERE node_id=?", (node_id,)
    return [{"global_id": f"{r['node_id']}:{r['problem_id']}", **json.loads(r["payload"])} for r in node.store.all(sql, par)]


def to_open311(node: CityNode, pub: dict) -> dict:
    """Open311 GeoReport v2 style service request (subset)."""
    from datetime import datetime, timezone
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
    return {
        "service_request_id": f"{node.node_id}:{pub['id']}",
        "status": "closed" if pub["status"] == DONE else "open",
        "service_code": "road_pothole",
        "service_name": "Pothole",
        "description": f"Pothole ({pub['severity']} severity, priority {pub['priority']}) "
                       f"- trust: {pub['trust']}",
        "lat": pub["lat"], "long": pub["lon"],
        "requested_datetime": iso(pub["first_seen"]),
        "updated_datetime": iso(pub["last_seen"]),
        "agency_responsible": None,
    }
