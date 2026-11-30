"""Fork de Javi: conversaciones del chat guardadas en el servidor.

Hasta ahora el historial vivía solo en el ``localStorage`` de la app. Este
router lo guarda en ``<config>/conversations.db`` (SQLite) para que no se
pierda al borrar los datos del navegador y para poder buscar en el contenido
de los mensajes con FTS5.

Formato: el mismo que usa el frontend (``Conversation`` y ``ChatMessage`` en
``frontend/src/types/index.ts``), en camelCase. Cada mensaje se guarda entero
como JSON (tiene muchos campos opcionales: ``attachments``, ``contextText``,
``toolCalls``, ``telemetry``…) y, aparte, en columnas lo que hace falta para
consultar: ``id``, ``parentId``, ``role``, ``content`` y ``timestamp``.

Ramas: cada mensaje puede llevar ``parentId`` y la conversación guarda en
``activeLeafId`` el último mensaje de la rama visible. Una lista sin
``parentId`` es una sola rama (el padre es el mensaje anterior).

Rutas (todas solo desde este ordenador):

* ``GET    /v1/conversations[?include_messages=true][&include_deleted_ids=true]``
  (devuelve también ``dbId`` y, si se pide, las lápidas en ``deletedIds``)
* ``POST   /v1/conversations``                 crea (el id es opcional)
* ``POST   /v1/conversations/import``          sube varias de golpe (migración)
* ``GET    /v1/conversations/search?q=``       búsqueda de texto completo
* ``GET    /v1/conversations/{id}``
* ``PUT    /v1/conversations/{id}``            crea o sustituye entera
* ``PATCH  /v1/conversations/{id}``            título, modelo, rama activa…
* ``DELETE /v1/conversations/{id}``
* ``POST   /v1/conversations/{id}/messages``   añade un mensaje
* ``PUT    /v1/conversations/{id}/messages/{mid}``
* ``DELETE /v1/conversations/{id}/messages/{mid}``

``contextText`` (el texto de los documentos adjuntos) puede ocupar mucho y la
app lo recorta de su caché local cuando no cabe. Para que una subida desde esa
caché no lo borre aquí, si un mensaje llega sin ``contextText`` y el guardado
lo tenía, se conserva.

En los fragmentos de la búsqueda, el texto que coincide va entre los
caracteres de control ``\\u0002`` (inicio) y ``\\u0003`` (fin).
"""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query

from openjarvis.core.paths import get_config_dir
from openjarvis.server.javi_update import _require_local

router = APIRouter(
    prefix="/v1/conversations",
    tags=["conversations"],
    dependencies=[Depends(_require_local)],
)

HIGHLIGHT_START = "\u0002"
HIGHLIGHT_END = "\u0003"
SEARCH_LIMIT = 50
# Campos de la conversación que tienen columna propia; el resto va a ``extra``.
_CONV_FIELDS = {
    "id",
    "title",
    "model",
    "projectId",
    "createdAt",
    "updatedAt",
    "activeLeafId",
    "messages",
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    id             TEXT PRIMARY KEY,
    title          TEXT NOT NULL DEFAULT 'New chat',
    model          TEXT NOT NULL DEFAULT 'default',
    project_id     TEXT,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    active_leaf_id TEXT,
    extra          TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS messages (
    conversation_id TEXT NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE,
    id              TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    parent_id       TEXT,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL DEFAULT '',
    timestamp       INTEGER NOT NULL DEFAULT 0,
    data            TEXT NOT NULL,
    PRIMARY KEY (conversation_id, id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content,
    conversation_id UNINDEXED,
    message_id UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 2'
);
-- Fork de Javi: lápidas. Prueba positiva de que una conversación se borró
-- aquí; la app solo borra su copia local si la ve en esta lista.
CREATE TABLE IF NOT EXISTS deleted_conversations (
    id         TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
);
-- Fork de Javi: ``db_id`` identifica esta base de datos. Si se borra o se
-- recrea, cambia, y la app vuelve a subir todo lo que tiene en local.
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

_lock = threading.Lock()


def _db_path() -> Path:
    return get_config_dir() / "conversations.db"


@contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    path = _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        conn.executescript(_SCHEMA)
        conn.execute(
            "INSERT OR IGNORE INTO meta (key, value) VALUES ('db_id', ?)",
            (uuid.uuid4().hex,),
        )
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _now_ms() -> int:
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Validación
# ---------------------------------------------------------------------------


def _as_int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _clean_message(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise HTTPException(status_code=422, detail="Mensaje no válido")
    msg = dict(raw)
    mid = msg.get("id")
    if not isinstance(mid, str) or not mid:
        raise HTTPException(status_code=422, detail="Falta el id del mensaje")
    if msg.get("role") not in ("user", "assistant"):
        raise HTTPException(status_code=422, detail="role debe ser user o assistant")
    if not isinstance(msg.get("content", ""), str):
        raise HTTPException(status_code=422, detail="content debe ser texto")
    msg.setdefault("content", "")
    msg["timestamp"] = _as_int(msg.get("timestamp"), _now_ms())
    parent = msg.get("parentId")
    if parent is not None and not isinstance(parent, str):
        raise HTTPException(status_code=422, detail="parentId debe ser texto")
    return msg


def _search_text(content: str) -> str:
    """Texto que se indexa: sin razonamiento ni marcas de resaltado."""
    text = re.sub(r"<think>[\s\S]*?</think>", " ", content, flags=re.I)
    text = re.sub(r"<think>[\s\S]*$", " ", text, flags=re.I)
    return text.replace(HIGHLIGHT_START, "").replace(HIGHLIGHT_END, "")


# ---------------------------------------------------------------------------
# Acceso a datos
# ---------------------------------------------------------------------------


def _messages_of(conn: sqlite3.Connection, conv_id: str) -> List[Dict[str, Any]]:
    rows = conn.execute(
        "SELECT data FROM messages WHERE conversation_id = ? ORDER BY seq",
        (conv_id,),
    ).fetchall()
    return [json.loads(r["data"]) for r in rows]


def _conv_dict(
    conn: sqlite3.Connection, row: sqlite3.Row, include_messages: bool
) -> Dict[str, Any]:
    try:
        extra = json.loads(row["extra"] or "{}")
    except ValueError:
        extra = {}
    conv: Dict[str, Any] = {
        **(extra if isinstance(extra, dict) else {}),
        "id": row["id"],
        "title": row["title"],
        "model": row["model"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    if row["project_id"]:
        conv["projectId"] = row["project_id"]
    if row["active_leaf_id"]:
        conv["activeLeafId"] = row["active_leaf_id"]
    if include_messages:
        conv["messages"] = _messages_of(conn, row["id"])
    else:
        conv["messageCount"] = conn.execute(
            "SELECT COUNT(*) FROM messages WHERE conversation_id = ?", (row["id"],)
        ).fetchone()[0]
    return conv


def _insert_message(
    conn: sqlite3.Connection, conv_id: str, msg: Dict[str, Any], seq: int
) -> None:
    conn.execute(
        "INSERT INTO messages (conversation_id, id, seq, parent_id, role, content,"
        " timestamp, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            conv_id,
            msg["id"],
            seq,
            msg.get("parentId"),
            msg["role"],
            msg["content"],
            msg["timestamp"],
            json.dumps(msg, ensure_ascii=False),
        ),
    )
    conn.execute(
        "INSERT INTO messages_fts (content, conversation_id, message_id)"
        " VALUES (?, ?, ?)",
        (_search_text(msg["content"]), conv_id, msg["id"]),
    )


def _delete_fts(
    conn: sqlite3.Connection, conv_id: str, message_id: Optional[str] = None
) -> None:
    if message_id is None:
        conn.execute("DELETE FROM messages_fts WHERE conversation_id = ?", (conv_id,))
    else:
        conn.execute(
            "DELETE FROM messages_fts WHERE conversation_id = ? AND message_id = ?",
            (conv_id, message_id),
        )


def _context_texts(conn: sqlite3.Connection, conv_id: str) -> Dict[str, str]:
    """``contextText`` guardado de cada mensaje de la conversación."""
    out: Dict[str, str] = {}
    for msg in _messages_of(conn, conv_id):
        text = msg.get("contextText")
        if isinstance(text, str) and text:
            out[msg["id"]] = text
    return out


def _upsert(conn: sqlite3.Connection, body: Dict[str, Any]) -> str:
    """Crea o sustituye una conversación entera (con sus mensajes)."""
    conv_id = body.get("id") or uuid.uuid4().hex
    if not isinstance(conv_id, str):
        raise HTTPException(status_code=422, detail="id no válido")
    raw_messages = body.get("messages") or []
    if not isinstance(raw_messages, list):
        raise HTTPException(status_code=422, detail="messages debe ser una lista")
    messages = [_clean_message(m) for m in raw_messages]
    seen: set[str] = set()
    for m in messages:
        if m["id"] in seen:
            raise HTTPException(status_code=422, detail=f"Mensaje repetido: {m['id']}")
        seen.add(m["id"])
    now = _now_ms()
    created = _as_int(body.get("createdAt"), now)
    updated = _as_int(body.get("updatedAt"), now)
    extra = {k: v for k, v in body.items() if k not in _CONV_FIELDS}
    conn.execute(
        """
        INSERT INTO conversations
            (id, title, model, project_id, created_at, updated_at,
             active_leaf_id, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title, model = excluded.model,
            project_id = excluded.project_id, created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            active_leaf_id = excluded.active_leaf_id, extra = excluded.extra
        """,
        (
            conv_id,
            str(body.get("title") or "New chat"),
            str(body.get("model") or "default"),
            body.get("projectId") or None,
            created,
            updated,
            body.get("activeLeafId") or None,
            json.dumps(extra, ensure_ascii=False),
        ),
    )
    previous = _context_texts(conn, conv_id)
    for msg in messages:
        if "contextText" not in msg and msg["id"] in previous:
            msg["contextText"] = previous[msg["id"]]
    conn.execute("DELETE FROM messages WHERE conversation_id = ?", (conv_id,))
    _delete_fts(conn, conv_id)
    for seq, msg in enumerate(messages):
        _insert_message(conn, conv_id, msg, seq)
    # Fork de Javi: subirla otra vez la «resucita»: ya no cuenta como borrada.
    conn.execute("DELETE FROM deleted_conversations WHERE id = ?", (conv_id,))
    return conv_id


def _db_id(conn: sqlite3.Connection) -> str:
    row = conn.execute("SELECT value FROM meta WHERE key = 'db_id'").fetchone()
    return row["value"]


def _get_row(conn: sqlite3.Connection, conv_id: str) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Conversación no encontrada")
    return row


def _touch(conn: sqlite3.Connection, conv_id: str) -> None:
    conn.execute(
        "UPDATE conversations SET updated_at = ? WHERE id = ?", (_now_ms(), conv_id)
    )


def _fts_query(q: str) -> str:
    """Convierte lo que escribe el usuario en una consulta FTS5 segura.

    Cada palabra va entre comillas (así no se interpretan operadores) y con
    ``*`` para que encuentre también las palabras que empiezan así.
    """
    words = re.findall(r"\w+", q, flags=re.UNICODE)
    return " ".join(f'"{w}"*' for w in words[:12])


def search_messages(q: str, limit: int = SEARCH_LIMIT) -> List[Dict[str, Any]]:
    query = _fts_query(q)
    if not query:
        return []
    with _lock, _connect() as conn:
        rows = conn.execute(
            f"""
            SELECT f.conversation_id, f.message_id,
                   snippet(messages_fts, 0, '{HIGHLIGHT_START}', '{HIGHLIGHT_END}',
                           '…', 16) AS snippet,
                   c.title, m.role, m.timestamp
            FROM messages_fts f
            JOIN conversations c ON c.id = f.conversation_id
            JOIN messages m ON m.conversation_id = f.conversation_id
                           AND m.id = f.message_id
            WHERE messages_fts MATCH ?
            ORDER BY bm25(messages_fts), m.timestamp DESC
            LIMIT ?
            """,
            (query, limit),
        ).fetchall()
    return [
        {
            "conversationId": r["conversation_id"],
            "conversationTitle": r["title"],
            "messageId": r["message_id"],
            "role": r["role"],
            "timestamp": r["timestamp"],
            "snippet": r["snippet"],
        }
        for r in rows
    ]


# ---------------------------------------------------------------------------
# Rutas
# ---------------------------------------------------------------------------


@router.get("")
def list_conversations(
    include_messages: bool = False, include_deleted_ids: bool = False
) -> Dict[str, Any]:
    """Lista las conversaciones.

    Fork de Javi: devuelve siempre ``dbId`` (identidad de esta base de datos)
    y, con ``include_deleted_ids=true``, ``deletedIds``: las lápidas de las
    conversaciones borradas aquí.
    """
    with _lock, _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM conversations ORDER BY updated_at DESC"
        ).fetchall()
        out: Dict[str, Any] = {
            "conversations": [_conv_dict(conn, r, include_messages) for r in rows],
            "dbId": _db_id(conn),
        }
        if include_deleted_ids:
            out["deletedIds"] = [
                r["id"]
                for r in conn.execute(
                    "SELECT id FROM deleted_conversations ORDER BY deleted_at, id"
                ).fetchall()
            ]
        return out


@router.post("")
def create_conversation(body: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        if body.get("id") and conn.execute(
            "SELECT 1 FROM conversations WHERE id = ?", (body["id"],)
        ).fetchone():
            raise HTTPException(status_code=409, detail="Ya existe esa conversación")
        conv_id = _upsert(conn, body)
        return _conv_dict(conn, _get_row(conn, conv_id), True)


@router.post("/import")
def import_conversations(body: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    """Sube varias conversaciones de golpe (migración desde localStorage).

    Con ``overwrite=false`` (por defecto) no toca las que ya existen.

    Fork de Javi: se valida conversación a conversación. Una mala (mensaje no
    válido, id repetido en el lote…) no tumba las demás: va a ``errors`` con
    su ``index``, su ``id`` (si lo tiene) y el motivo, y no deja nada a medias.
    """
    items = body.get("conversations")
    if not isinstance(items, list):
        raise HTTPException(status_code=422, detail="conversations debe ser una lista")
    overwrite = bool(body.get("overwrite", False))
    imported: List[str] = []
    skipped: List[str] = []
    errors: List[Dict[str, Any]] = []
    seen: set[str] = set()
    with _lock, _connect() as conn:
        for index, item in enumerate(items):
            item_id = item.get("id") if isinstance(item, dict) else None
            if not isinstance(item_id, str):
                item_id = None
            if not isinstance(item, dict):
                errors.append(
                    {"index": index, "id": None, "detail": "Conversación no válida"}
                )
                continue
            if item_id is not None and item_id in seen:
                errors.append(
                    {
                        "index": index,
                        "id": item_id,
                        "detail": "Conversación repetida en el lote",
                    }
                )
                continue
            if item_id is not None:
                seen.add(item_id)
            exists = item_id and conn.execute(
                "SELECT 1 FROM conversations WHERE id = ?", (item_id,)
            ).fetchone()
            if exists and not overwrite:
                skipped.append(item_id)
                continue
            # Cada conversación en su propio punto de guardado: si falla, se
            # deshace solo lo suyo.
            conn.execute("SAVEPOINT import_item")
            try:
                conv_id = _upsert(conn, item)
            except HTTPException as exc:
                conn.execute("ROLLBACK TO SAVEPOINT import_item")
                conn.execute("RELEASE SAVEPOINT import_item")
                errors.append({"index": index, "id": item_id, "detail": exc.detail})
                continue
            conn.execute("RELEASE SAVEPOINT import_item")
            imported.append(conv_id)
    return {"imported": imported, "skipped": skipped, "errors": errors}


@router.get("/search")
def search(
    q: str = Query("", max_length=500), limit: int = Query(SEARCH_LIMIT, ge=1, le=200)
) -> Dict[str, Any]:
    return {"results": search_messages(q, limit)}


@router.get("/{conv_id}")
def get_conversation(conv_id: str) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        return _conv_dict(conn, _get_row(conn, conv_id), True)


@router.put("/{conv_id}")
def put_conversation(conv_id: str, body: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        _upsert(conn, {**body, "id": conv_id})
        return _conv_dict(conn, _get_row(conn, conv_id), True)


@router.patch("/{conv_id}")
def patch_conversation(
    conv_id: str, body: Dict[str, Any] = Body(...)
) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        row = _get_row(conn, conv_id)
        title = body.get("title", row["title"])
        if not isinstance(title, str) or not title.strip():
            raise HTTPException(status_code=422, detail="El título no puede estar vacío")
        extra = json.loads(row["extra"] or "{}")
        extra.update({k: v for k, v in body.items() if k not in _CONV_FIELDS})
        conn.execute(
            """
            UPDATE conversations SET title = ?, model = ?, project_id = ?,
                active_leaf_id = ?, updated_at = ?, extra = ?
            WHERE id = ?
            """,
            (
                title.strip(),
                str(body.get("model", row["model"])),
                body.get("projectId", row["project_id"]) or None,
                body.get("activeLeafId", row["active_leaf_id"]) or None,
                _as_int(body.get("updatedAt"), _now_ms()),
                json.dumps(extra, ensure_ascii=False),
                conv_id,
            ),
        )
        return _conv_dict(conn, _get_row(conn, conv_id), False)


@router.delete("/{conv_id}")
def delete_conversation(conv_id: str) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        # Fork de Javi: la lápida se deja aunque no exista (otra copia local
        # de esa conversación también debe darse por borrada).
        conn.execute(
            "INSERT OR REPLACE INTO deleted_conversations (id, deleted_at)"
            " VALUES (?, ?)",
            (conv_id, _now_ms()),
        )
        existed = (
            conn.execute(
                "SELECT 1 FROM conversations WHERE id = ?", (conv_id,)
            ).fetchone()
            is not None
        )
        if existed:
            _delete_fts(conn, conv_id)
            conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,))
    if not existed:
        raise HTTPException(status_code=404, detail="Conversación no encontrada")
    return {"deleted": conv_id}


@router.post("/{conv_id}/messages")
def add_message(conv_id: str, body: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    msg = _clean_message(body)
    with _lock, _connect() as conn:
        _get_row(conn, conv_id)
        if conn.execute(
            "SELECT 1 FROM messages WHERE conversation_id = ? AND id = ?",
            (conv_id, msg["id"]),
        ).fetchone():
            raise HTTPException(status_code=409, detail="Ya existe ese mensaje")
        seq = conn.execute(
            "SELECT COALESCE(MAX(seq), -1) + 1 FROM messages WHERE conversation_id = ?",
            (conv_id,),
        ).fetchone()[0]
        _insert_message(conn, conv_id, msg, seq)
        _touch(conn, conv_id)
    return msg


@router.put("/{conv_id}/messages/{message_id}")
def put_message(
    conv_id: str, message_id: str, body: Dict[str, Any] = Body(...)
) -> Dict[str, Any]:
    msg = _clean_message({**body, "id": message_id})
    with _lock, _connect() as conn:
        _get_row(conn, conv_id)
        row = conn.execute(
            "SELECT seq FROM messages WHERE conversation_id = ? AND id = ?",
            (conv_id, message_id),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Mensaje no encontrado")
        previous = _context_texts(conn, conv_id).get(message_id)
        if "contextText" not in msg and previous:
            msg["contextText"] = previous
        conn.execute(
            "DELETE FROM messages WHERE conversation_id = ? AND id = ?",
            (conv_id, message_id),
        )
        _delete_fts(conn, conv_id, message_id)
        _insert_message(conn, conv_id, msg, row["seq"])
        _touch(conn, conv_id)
    return msg


@router.delete("/{conv_id}/messages/{message_id}")
def delete_message(conv_id: str, message_id: str) -> Dict[str, Any]:
    with _lock, _connect() as conn:
        _get_row(conn, conv_id)
        cur = conn.execute(
            "DELETE FROM messages WHERE conversation_id = ? AND id = ?",
            (conv_id, message_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Mensaje no encontrado")
        _delete_fts(conn, conv_id, message_id)
        _touch(conn, conv_id)
    return {"deleted": message_id}
