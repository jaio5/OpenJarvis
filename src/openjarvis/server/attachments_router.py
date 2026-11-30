"""Fork de Javi: adjuntos del chat.

``POST /v1/attachments/extract`` recibe un archivo y devuelve su texto para
que la interfaz lo meta en el mensaje como bloque ``<documento>``. Las
imágenes no pasan por aquí: van en el propio mensaje como ``image_url``.

``extract_text`` también lo usan los proyectos (``projects_router``).
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import PurePath

from fastapi import APIRouter, File, HTTPException, UploadFile

from openjarvis.server.upload_router import (
    _extract_text_from_docx,
    _extract_text_from_pdf,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/attachments", tags=["attachments"])

MAX_BYTES = 20 * 1024 * 1024
MAX_CHARS = 100_000

# Texto plano y código: se leen tal cual.
TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml",
    ".yml", ".toml", ".ini", ".cfg", ".conf", ".env.example", ".xml", ".html",
    ".htm", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
    ".py", ".ipynb", ".rs", ".go", ".java", ".kt", ".c", ".h", ".cpp", ".hpp",
    ".cc", ".cs", ".rb", ".php", ".swift", ".lua", ".luau", ".sql", ".sh",
    ".bash", ".ps1", ".psm1", ".bat", ".cmd", ".ino", ".gd", ".vue",
    ".svelte", ".svg", ".log", ".srt", ".vtt", ".tex", ".r", ".m", ".dart",
}
DOC_EXTENSIONS = {".pdf", ".docx"}


class AttachmentError(ValueError):
    """El archivo no se puede convertir en texto."""


def _ext(filename: str) -> str:
    return PurePath(filename.lower()).suffix


def is_supported(filename: str) -> bool:
    ext = _ext(filename)
    return ext in TEXT_EXTENSIONS or ext in DOC_EXTENSIONS


def _decode(data: bytes) -> str:
    if b"\x00" in data[:4096]:
        raise AttachmentError("parece un archivo binario")
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    raise AttachmentError("no se pudo leer como texto")  # pragma: no cover


def extract_text(filename: str, data: bytes) -> tuple[str, bool]:
    """Devuelve ``(texto, recortado)``. Lanza ``AttachmentError``."""
    if len(data) > MAX_BYTES:
        raise AttachmentError("supera 20 MB")
    ext = _ext(filename)
    if ext == ".pdf":
        text = _extract_text_from_pdf(data)
    elif ext == ".docx":
        text = _extract_text_from_docx(data)
    elif ext in TEXT_EXTENSIONS or not ext:
        text = _decode(data)
    else:
        raise AttachmentError(f"tipo de archivo no admitido ({ext})")
    text = text.strip()
    if not text:
        raise AttachmentError("no contiene texto (¿PDF escaneado?)")
    truncated = len(text) > MAX_CHARS
    return (text[:MAX_CHARS], truncated)


@router.post("/extract")
async def extract(file: UploadFile = File(...)) -> dict:
    name = PurePath(file.filename or "archivo").name
    data = await file.read(MAX_BYTES + 1)
    try:
        text, truncated = await asyncio.to_thread(extract_text, name, data)
    except AttachmentError as exc:
        raise HTTPException(status_code=422, detail=f"{name}: {exc}") from exc
    return {
        "name": name,
        "chars": len(text),
        "truncated": truncated,
        "text": text,
    }


__all__ = ["AttachmentError", "extract_text", "is_supported", "router"]
