"""Normalize legend text and symbol images for exact and visual comparison."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

import fitz

TOKEN_SYNONYMS = {"electric": "electrical"}
PHRASE_ALIASES = {
    "e box": "electrical box",
    "electrical junction box": "electrical box",
}
NORMALIZED_IMAGE_SIZE = 64
PERCEPTUAL_HASH_SIZE = 8
SIMILAR_HASH_DISTANCE = 8


def normalize_label(value: str | None) -> str:
    """Case, punctuation, and whitespace folding. Synonyms are not applied."""
    text = (value or "").casefold().replace("&", " and ")
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return " ".join(text.split())


def canonical_label(value: str | None) -> str:
    """Label used to reuse a canonical concept. Exact text stays on the observation."""
    tokens = [TOKEN_SYNONYMS.get(token, token) for token in normalize_label(value).split()]
    phrase = " ".join(tokens)
    return PHRASE_ALIASES.get(phrase, phrase)


def labels_match(left: str | None, right: str | None) -> bool:
    return bool(canonical_label(left)) and canonical_label(left) == canonical_label(right)


def hamming_distance(left: str | None, right: str | None) -> int:
    if not left or not right or len(left) != len(right):
        return PERCEPTUAL_HASH_SIZE * PERCEPTUAL_HASH_SIZE
    return (int(left, 16) ^ int(right, 16)).bit_count()


def hashes_look_similar(left: str | None, right: str | None) -> bool:
    return hamming_distance(left, right) <= SIMILAR_HASH_DISTANCE


def _resize_gray(samples: bytes, width: int, height: int, size: int) -> bytes:
    output = bytearray(size * size)
    for y in range(size):
        source_y = min(height - 1, y * height // size)
        for x in range(size):
            source_x = min(width - 1, x * width // size)
            output[y * size + x] = samples[source_y * width + source_x]
    return bytes(output)


def _crop_near_white(samples: bytes, width: int, height: int, threshold: int = 245) -> tuple[bytes, int, int]:
    def dark(x: int, y: int) -> bool:
        return samples[y * width + x] < threshold

    min_x, min_y, max_x, max_y = width, height, -1, -1
    for y in range(height):
        for x in range(width):
            if dark(x, y):
                min_x = min(min_x, x)
                min_y = min(min_y, y)
                max_x = max(max_x, x)
                max_y = max(max_y, y)
    if max_x < min_x or max_y < min_y:
        return samples, width, height
    cropped_width = max_x - min_x + 1
    cropped_height = max_y - min_y + 1
    cropped = bytearray(cropped_width * cropped_height)
    for y in range(cropped_height):
        start = (min_y + y) * width + min_x
        cropped[y * cropped_width : (y + 1) * cropped_width] = samples[start : start + cropped_width]
    return bytes(cropped), cropped_width, cropped_height


def _average_hash(samples: bytes, size: int = PERCEPTUAL_HASH_SIZE) -> str:
    small = _resize_gray(samples, NORMALIZED_IMAGE_SIZE, NORMALIZED_IMAGE_SIZE, size)
    average = sum(small) / len(small)
    bits = 0
    for index, pixel in enumerate(small):
        if pixel >= average:
            bits |= 1 << index
    width = (size * size) // 4
    return f"{bits:0{width}x}"


def fingerprint_image(path: str | Path) -> tuple[str, str] | None:
    """Return a cryptographic hash and a perceptual hash of the normalized symbol crop."""
    source = Path(path)
    if not source.is_file():
        return None
    document = fitz.open(source)
    try:
        if document.page_count < 1:
            return None
        pixmap = document[0].get_pixmap(colorspace=fitz.csGRAY, alpha=False)
        cropped, width, height = _crop_near_white(pixmap.samples, pixmap.width, pixmap.height)
    except Exception:
        return None
    finally:
        document.close()
    normalized = _resize_gray(cropped, width, height, NORMALIZED_IMAGE_SIZE)
    return hashlib.sha256(normalized).hexdigest(), _average_hash(normalized)
