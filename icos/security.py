"""Auth tokens (HMAC-SHA256), role permissions and rate limiting.

Prototype-grade identity: stateless signed bearer tokens. Production should use
OpenID Connect (see architecture doc); the role model stays the same.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from collections import defaultdict, deque

from .errors import AuthError, Forbidden, RateLimited

ROLES = ("citizen", "crew", "verifier", "admin")


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def make_token(secret: bytes, user: str, role: str, ttl_s: int = 86400, now: float | None = None) -> str:
    if role not in ROLES:
        raise ValueError("unknown role")
    now = time.time() if now is None else now
    payload = _b64(json.dumps({"u": user, "r": role, "exp": int(now + ttl_s)}, separators=(",", ":")).encode())
    sig = _b64(hmac.new(secret, payload.encode(), hashlib.sha256).digest())
    return f"{payload}.{sig}"


def verify_token(secret: bytes, token: str, now: float | None = None) -> dict:
    try:
        payload, sig = token.split(".")
        good = _b64(hmac.new(secret, payload.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, good):
            raise AuthError("bad_signature")
        data = json.loads(_unb64(payload))
    except AuthError:
        raise
    except Exception:
        raise AuthError("malformed_token")
    now = time.time() if now is None else now
    if data.get("exp", 0) < now:
        raise AuthError("token_expired")
    if data.get("r") not in ROLES:
        raise AuthError("bad_role")
    return {"user": data["u"], "role": data["r"]}


def require_role(identity: dict, *allowed: str):
    if identity["role"] not in allowed:
        raise Forbidden(f"role '{identity['role']}' may not perform this action")


class RateLimiter:
    """Sliding-window limiter keyed by user id. Clock is injected by the caller."""

    def __init__(self, max_events: int = 20, window_s: float = 3600.0):
        self.max_events, self.window_s = max_events, window_s
        self._events: dict[str, deque] = defaultdict(deque)

    def check(self, key: str, now: float):
        q = self._events[key]
        while q and q[0] <= now - self.window_s:
            q.popleft()
        if len(q) >= self.max_events:
            raise RateLimited(f"limit of {self.max_events} submissions per {int(self.window_s)}s reached")
        q.append(now)
