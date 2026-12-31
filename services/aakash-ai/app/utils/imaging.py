"""Image / hashing helpers shared across services.

Kept dependency-light: only NumPy + Pillow are required.  OpenCV is imported
lazily where used so importing this module never fails on a headless box.
"""
from __future__ import annotations

import hashlib
from io import BytesIO

import numpy as np
from PIL import Image


def page_hash(image: np.ndarray) -> str:
    """Stable content hash of a rendered page (used to cache duplicates)."""
    return hashlib.sha1(np.ascontiguousarray(image).tobytes()).hexdigest()


def perceptual_hash(image: np.ndarray, size: int = 16) -> str:
    """Cheap average-hash for near-duplicate page detection."""
    img = Image.fromarray(image).convert("L").resize((size, size))
    arr = np.asarray(img, dtype=np.float32)
    bits = (arr > arr.mean()).flatten()
    return "".join("1" if b else "0" for b in bits)


def hamming(a: str, b: str) -> int:
    if len(a) != len(b):
        return max(len(a), len(b))
    return sum(c1 != c2 for c1, c2 in zip(a, b))


def is_blank(image: np.ndarray, ink_threshold: float = 0.002) -> bool:
    """A page is blank if it has almost no dark ink pixels."""
    gray = np.asarray(Image.fromarray(image).convert("L"))
    ink = np.mean(gray < 200)
    return ink < ink_threshold


def to_png_bytes(image: np.ndarray) -> bytes:
    buf = BytesIO()
    Image.fromarray(image).save(buf, format="PNG")
    return buf.getvalue()


def to_base64_png(image: np.ndarray) -> str:
    import base64

    return base64.b64encode(to_png_bytes(image)).decode("ascii")


def crop(image: np.ndarray, x: float, y: float, w: float, h: float) -> np.ndarray:
    H, W = image.shape[:2]
    x0 = max(0, int(x))
    y0 = max(0, int(y))
    x1 = min(W, int(x + w))
    y1 = min(H, int(y + h))
    if x1 <= x0 or y1 <= y0:
        return image[0:1, 0:1]
    return image[y0:y1, x0:x1]
