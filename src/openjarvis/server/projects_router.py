"""Fork de Javi: proyectos (como los Projects de Claude).

Un proyecto tiene nombre, instrucciones propias y archivos de conocimiento.
Los chats creados dentro de un proyecto mandan ``project_id`` y el servidor
antepone al mensaje de sistema las instrucciones y los fragmentos de los
archivos más relevantes para la última pregunta (``build_project_prompt``).

Todo vive en ``<config>/projects.db`` (SQLite). Los trozos de los archivos
van en una tabla FTS5 propia: ``KnowledgeStore`` guarda los metadatos como
JSON y no filtra por ``project_id``, y así el borrado de un proyecto o de un
archivo es trivial. La búsqueda usa bm25 con el tokenizador ``unicode61``
sin tildes y prefijos de cada palabra, lo que funciona razonablemente bien
en español (``canciones`` encuentra ``canción``).
"""

from __future__ import annotations

import asyncio
import re
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path, PurePath
from typing import Any, Iterator, List, Optional

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel

from openjarvis.core.paths import get_config_dir
from openjarvis.server.attachments_router import (
    MAX_BYTES,
    AttachmentError,
    extract_text,
)
from openjarvis.server.upload_router import _chunk_text

router = APIRouter(prefix="/v1/projects", tags=["projects"])

DEFAULT_K = 6
# Tope de caracteres de fragmentos que se meten en el prompt.
MAX_CONTEXT_CHARS = 8000

_SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    private      INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_files (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    size        INTEGER NOT NULL DEFAULT 0,
    chars       INTEGER NOT NULL DEFAULT 0,
    chunks      INTEGER NOT NULL DEFAULT 0,
    truncated   INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pf_project ON project_files(project_id);
CREATE VIRTUAL TABLE IF NOT EXISTS project_chunks USING fts5(
    content,
    project_id UNINDEXED,
    file_id UNINDEXED,
    file_name UNINDEXED,
    chunk_index UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2'
);
"""

_lock = threading.Lock()

# Palabras vacías del español (y unas pocas del inglés) que no aportan nada
# a la búsqueda.
_STOPWORDS = {
    "a", "al", "algo", "como", "con", "cual", "cuales", "cuando", "de", "del",
    "dime", "donde", "el", "ella", "en", "es", "esa", "ese", "eso", "esta",
    "este", "esto", "hay", "la", "las", "le", "les", "lo", "los", "me", "mi",
    "mis", "muy", "no", "nos", "o", "para", "pero", "por", "que", "qué",
    "quien", "se", "ser", "si", "sin", "sobre", "son", "su", "sus", "te",
    "tu", "tus", "un", "una", "uno", "unos", "unas", "y", "ya", "yo",
    "puedes", "puede", "hacer", "hace", "segun", "según",
    "the", "and", "of", "to", "in", "is", "what", "how",
}


def _db_path() -> Path:
    return get_config_dir() / "projects.db"


@contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    path = _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        conn.executescript(_SCHEMA)
        _migrate(conn)
        yield conn
        conn.commit()
    finally:
        conn.close()


def _migrate(conn: sqlite3.Connection) -> None:
    """Fork de Javi: añade columnas nuevas a bases de datos antiguas."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(projects)")}
    if "private" not in cols:
        conn.execute(
            "ALTER TABLE projects ADD COLUMN private INTEGER NOT NULL DEFAULT 0"
        )


def _now_ms() -> int:
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Acceso a datos
# ---------------------------------------------------------------------------


def _project_dict(row: sqlite3.Row, file_count: int = 0) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "instructions": row["instructions"],
        # Fork de Javi: privado = nunca usar modelos en la nube.
        "private": bool(row["private"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "file_count": file_count,
    }


def _file_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "project_id": row["project_id"],
        "name": row["name"],
        "size": row["size"],
        "chars": row["chars"],
        "chunks": row["chunks"],
        "truncated": bool(row["truncated"]),
        "created_at": row["created_at"],
    }


def list_projects() -> List[dict[str, Any]]:
    with _lock, _connect() as conn:
        rows = conn.execute(
            """
            SELECT p.*, (SELECT COUNT(*) FROM project_files f
                         WHERE f.project_id = p.id) AS file_count
            FROM projects p ORDER BY p.updated_at DESC
            """
        ).fetchall()
    return [_project_dict(r, r["file_count"]) for r in rows]


def get_project(project_id: str) -> Optional[dict[str, Any]]:
    with _lock, _connect() as conn:
        row = conn.execute(
            "SELECT * FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
        if row is None:
            return None
        count = conn.execute(
            "SELECT COUNT(*) FROM project_files WHERE project_id = ?",
            (project_id,),
        ).fetchone()[0]
    return _project_dict(row, count)


def create_project(
    name: str, instructions: str = "", private: bool = False
) -> dict[str, Any]:
    now = _now_ms()
    pid = uuid.uuid4().hex
    with _lock, _connect() as conn:
        conn.execute(
            "INSERT INTO projects (id, name, instructions, private, created_at,"
            " updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            (pid, name, instructions, int(private), now, now),
        )
    return get_project(pid)  # type: ignore[return-value]


def update_project(
    project_id: str,
    *,
    name: Optional[str] = None,
    instructions: Optional[str] = None,
    private: Optional[bool] = None,
) -> Optional[dict[str, Any]]:
    with _lock, _connect() as conn:
        row = conn.execute(
            "SELECT * FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
        if row is None:
            return None
        conn.execute(
            "UPDATE projects SET name = ?, instructions = ?, private = ?,"
            " updated_at = ? WHERE id = ?",
            (
                row["name"] if name is None else name,
                row["instructions"] if instructions is None else instructions,
                row["private"] if private is None else int(private),
                _now_ms(),
                project_id,
            ),
        )
    return get_project(project_id)


def is_private(project_id: Optional[str]) -> bool:
    """Fork de Javi: True si el proyecto existe y está marcado como privado."""
    if not project_id:
        return False
    with _lock, _connect() as conn:
        row = conn.execute(
            "SELECT private FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
    return bool(row and row["private"])


def delete_project(project_id: str) -> bool:
    with _lock, _connect() as conn:
        cur = conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
        conn.execute(
            "DELETE FROM project_files WHERE project_id = ?", (project_id,)
        )
        conn.execute(
            "DELETE FROM project_chunks WHERE project_id = ?", (project_id,)
        )
    return cur.rowcount > 0


def list_files(project_id: str) -> List[dict[str, Any]]:
    with _lock, _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM project_files WHERE project_id = ?"
            " ORDER BY created_at ASC",
            (project_id,),
        ).fetchall()
    return [_file_dict(r) for r in rows]


def add_file(
    project_id: str,
    name: str,
    text: str,
    *,
    size: int = 0,
    truncated: bool = False,
) -> dict[str, Any]:
    """Trocea *text* y lo indexa en el proyecto. Devuelve el archivo."""
    chunks = _chunk_text(text) or [text]
    fid = uuid.uuid4().hex
    now = _now_ms()
    with _lock, _connect() as conn:
        conn.execute(
            "INSERT INTO project_files (id, project_id, name, size, chars,"
            " chunks, truncated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (fid, project_id, name, size, len(text), len(chunks),
             int(truncated), now),
        )
        conn.executemany(
            "INSERT INTO project_chunks (content, project_id, file_id,"
            " file_name, chunk_index) VALUES (?, ?, ?, ?, ?)",
            [(c, project_id, fid, name, i) for i, c in enumerate(chunks)],
        )
        conn.execute(
            "UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id)
        )
        row = conn.execute(
            "SELECT * FROM project_files WHERE id = ?", (fid,)
        ).fetchone()
    return _file_dict(row)


def delete_file(project_id: str, file_id: str) -> bool:
    with _lock, _connect() as conn:
        cur = conn.execute(
            "DELETE FROM project_files WHERE id = ? AND project_id = ?",
            (file_id, project_id),
        )
        conn.execute(
            "DELETE FROM project_chunks WHERE file_id = ? AND project_id = ?",
            (file_id, project_id),
        )
    return cur.rowcount > 0


# ---------------------------------------------------------------------------
# Búsqueda
# ---------------------------------------------------------------------------


def _fts_query(query: str) -> str:
    """Convierte una pregunta en una consulta FTS5 tolerante.

    Quita palabras vacías y usa el prefijo de cada palabra (sin las dos
    últimas letras en las largas) para cubrir plurales y conjugaciones:
    ``proyectos`` -> ``"proyect"*``.
    """
    terms: list[str] = []
    for word in re.findall(r"\w+", query.lower()):
        if len(word) < 3 or word in _STOPWORDS:
            continue
        stem = word[: max(4, len(word) - 2)] if len(word) > 5 else word
        term = f'"{stem}"*'
        if term not in terms:
            terms.append(term)
    return " OR ".join(terms)


def search_project(project_id: str, query: str, k: int = DEFAULT_K) -> List[dict]:
    """Devuelve los *k* trozos más relevantes (bm25) del proyecto.

    Si la pregunta no casa con nada (p. ej. «resúmelo»), devuelve los primeros
    trozos de los archivos, que suelen dar el contexto general.
    """
    match = _fts_query(query or "")
    rows: list[sqlite3.Row] = []
    with _lock, _connect() as conn:
        if match:
            try:
                rows = conn.execute(
                    "SELECT content, file_id, file_name, chunk_index,"
                    " bm25(project_chunks) AS score FROM project_chunks"
                    " WHERE project_chunks MATCH ? AND project_id = ?"
                    " ORDER BY score LIMIT ?",
                    (match, project_id, k),
                ).fetchall()
            except sqlite3.OperationalError:
                rows = []
        if not rows:
            rows = conn.execute(
                "SELECT content, file_id, file_name, chunk_index, 0.0 AS score"
                " FROM project_chunks WHERE project_id = ?"
                " ORDER BY CAST(chunk_index AS INTEGER), rowid LIMIT ?",
                (project_id, k),
            ).fetchall()
    return [
        {
            "content": r["content"],
            "file_id": r["file_id"],
            "file_name": r["file_name"],
            "chunk_index": int(r["chunk_index"]),
            "score": float(r["score"]),
        }
        for r in rows
    ]


# ---------------------------------------------------------------------------
# Prompt
# ---------------------------------------------------------------------------


def format_project_prompt(
    name: str, instructions: str, chunks: List[dict]
) -> str:
    """Texto que se añade al mensaje de sistema en un chat del proyecto."""
    parts = [f"Estás trabajando dentro del proyecto «{name}»."]
    if instructions.strip():
        parts.append(
            "Instrucciones del proyecto (síguelas en todas tus respuestas):\n"
            + instructions.strip()
        )
    if chunks:
        budget = MAX_CONTEXT_CHARS
        blocks: list[str] = []
        for c in chunks:
            text = c["content"].strip()
            if budget <= 0:
                break
            text = text[:budget]
            budget -= len(text)
            blocks.append(
                f'<fragmento archivo="{c["file_name"]}">\n{text}\n</fragmento>'
            )
        parts.append(
            "Fragmentos de los archivos del proyecto relevantes para la "
            "pregunta. Úsalos si sirven y cita el archivo cuando los uses:\n\n"
            + "\n\n".join(blocks)
        )
    return "\n\n".join(parts)


def build_project_prompt(
    project_id: str, query: str, k: int = DEFAULT_K
) -> Optional[str]:
    """Instrucciones + fragmentos relevantes, o ``None`` si no hay proyecto."""
    project = get_project(project_id)
    if project is None:
        return None
    chunks = search_project(project_id, query, k) if project["file_count"] else []
    return format_project_prompt(project["name"], project["instructions"], chunks)


# ---------------------------------------------------------------------------
# Rutas
# ---------------------------------------------------------------------------


class ProjectCreate(BaseModel):
    name: str
    instructions: str = ""
    private: bool = False


class ProjectUpdate(BaseModel):
    name: Optional[str] = None
    instructions: Optional[str] = None
    private: Optional[bool] = None


def _require(project_id: str) -> dict[str, Any]:
    project = get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Proyecto no encontrado")
    return project


@router.get("")
async def http_list_projects() -> dict:
    return {"projects": await asyncio.to_thread(list_projects)}


@router.post("")
async def http_create_project(body: ProjectCreate) -> dict:
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="El nombre no puede estar vacío")
    return await asyncio.to_thread(
        create_project, name, body.instructions, body.private
    )


@router.get("/{project_id}")
async def http_get_project(project_id: str) -> dict:
    return await asyncio.to_thread(_require, project_id)


@router.put("/{project_id}")
async def http_update_project(project_id: str, body: ProjectUpdate) -> dict:
    name = body.name.strip() if body.name is not None else None
    if name is not None and not name:
        raise HTTPException(status_code=422, detail="El nombre no puede estar vacío")
    project = await asyncio.to_thread(
        update_project,
        project_id,
        name=name,
        instructions=body.instructions,
        private=body.private,
    )
    if project is None:
        raise HTTPException(status_code=404, detail="Proyecto no encontrado")
    return project


@router.delete("/{project_id}")
async def http_delete_project(project_id: str) -> dict:
    if not await asyncio.to_thread(delete_project, project_id):
        raise HTTPException(status_code=404, detail="Proyecto no encontrado")
    return {"deleted": True}


@router.get("/{project_id}/files")
async def http_list_files(project_id: str) -> dict:
    await asyncio.to_thread(_require, project_id)
    return {"files": await asyncio.to_thread(list_files, project_id)}


@router.post("/{project_id}/files")
async def http_upload_file(project_id: str, file: UploadFile = File(...)) -> dict:
    await asyncio.to_thread(_require, project_id)
    name = PurePath(file.filename or "archivo").name
    data = await file.read(MAX_BYTES + 1)
    try:
        text, truncated = await asyncio.to_thread(extract_text, name, data)
    except AttachmentError as exc:
        raise HTTPException(status_code=422, detail=f"{name}: {exc}") from exc
    return await asyncio.to_thread(
        add_file, project_id, name, text, size=len(data), truncated=truncated
    )


@router.delete("/{project_id}/files/{file_id}")
async def http_delete_file(project_id: str, file_id: str) -> dict:
    if not await asyncio.to_thread(delete_file, project_id, file_id):
        raise HTTPException(status_code=404, detail="Archivo no encontrado")
    return {"deleted": True}


__all__ = [
    "build_project_prompt",
    "format_project_prompt",
    "is_private",
    "router",
    "search_project",
]
