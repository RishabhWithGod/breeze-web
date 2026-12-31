"""HMAC signatures shared with the Node API (header X-Breeze-Signature)."""
from __future__ import annotations

import hashlib
import hmac

HEADER = "X-Breeze-Signature"


def sign(body: bytes, secret: str) -> str:
    return hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def verify(body: bytes, secret: str, signature: str | None) -> bool:
    if not secret or not signature:
        return False
    return hmac.compare_digest(sign(body, secret), signature)
