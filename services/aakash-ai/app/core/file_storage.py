import hashlib
import os
from pathlib import Path
from uuid import uuid4

from fastapi import UploadFile

from app.core.config import settings

ALLOWED_MIME_TYPES = {
    "application/pdf",
    "application/octet-stream",
}
# Large PDFs are copied to private storage in chunks so the request body is not held in memory.
UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024


def storage_root() -> Path:
    return Path(settings.private_storage_dir).resolve()


def resolve_storage_path(storage_key: str) -> Path:
    root = storage_root()
    path = (root / storage_key).resolve()
    if path != root and root not in path.parents:
        raise ValueError("Storage path escapes the private storage directory.")
    return path


def save_pdf_upload(upload: UploadFile) -> tuple[str, int, str, Path]:
    filename = Path(upload.filename or "").name
    extension = Path(filename).suffix.lower()
    if extension != ".pdf":
        raise ValueError("Only PDF files are accepted.")
    mime_type = (upload.content_type or "application/octet-stream").lower()
    if mime_type not in ALLOWED_MIME_TYPES:
        raise ValueError("Unsupported file content type. Upload a PDF.")

    storage_key = f"extractions/{uuid4().hex}.pdf"
    destination = resolve_storage_path(storage_key)
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    digest = hashlib.sha256()
    size = 0
    try:
        with destination.open("xb") as target:
            while True:
                chunk = upload.file.read(UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                size += len(chunk)
                if size > settings.max_upload_bytes:
                    limit_mb = settings.max_upload_bytes // (1024 * 1024)
                    raise ValueError(f"File exceeds the {limit_mb} MB upload limit.")
                digest.update(chunk)
                target.write(chunk)
        os.chmod(destination, 0o600)
    except Exception:
        destination.unlink(missing_ok=True)
        raise

    if size == 0:
        destination.unlink(missing_ok=True)
        raise ValueError("Empty files are not allowed.")
    return storage_key, size, digest.hexdigest(), destination
