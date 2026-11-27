"""Actualizar Artemisa desde GitHub (fork de Javi).

* ``GET  /api/javi/update`` compara el código local con ``origin/main``.
* ``POST /api/javi/update`` abre una ventana de PowerShell que ejecuta
  ``javi/setup-javi.ps1 -SkipModels -FromApp``: cierra la app, hace
  ``git pull``, reinstala dependencias, recompila la app y la vuelve a abrir.

Solo acepta peticiones desde este mismo ordenador.
"""

from __future__ import annotations

import logging
import os
import platform
import subprocess
from pathlib import Path
from typing import Any, Dict, List

from fastapi import APIRouter, HTTPException, Request

logger = logging.getLogger(__name__)

router = APIRouter()


def _repo_root() -> Path:
    env = os.environ.get("OPENJARVIS_ROOT", "").strip()
    if env and (Path(env) / ".git").exists():
        return Path(env)
    # src/openjarvis/server/javi_update.py -> raíz del repo
    return Path(__file__).resolve().parents[3]


def _git(args: List[str], timeout: float = 60.0) -> str:
    out = subprocess.run(
        ["git", *args],
        cwd=_repo_root(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip() or f"git {' '.join(args)} falló")
    return out.stdout.strip()


def _require_local(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status_code=403, detail="Solo desde este ordenador")


@router.get("/api/javi/update")
async def update_status(request: Request) -> Dict[str, Any]:
    _require_local(request)
    root = _repo_root()
    if not (root / ".git").exists():
        return {"available": False, "reason": f"{root} no es un repositorio git"}
    try:
        _git(["fetch", "--quiet", "origin", "main"], timeout=60)
        current = _git(["rev-parse", "--short", "HEAD"])
        latest = _git(["rev-parse", "--short", "origin/main"])
        behind = int(_git(["rev-list", "--count", "HEAD..origin/main"]) or 0)
        ahead = int(_git(["rev-list", "--count", "origin/main..HEAD"]) or 0)
        log = _git(["log", "--format=%h %s", "HEAD..origin/main", "-n", "10"])
        dirty = bool(_git(["status", "--porcelain", "--untracked-files=no"]))
    except Exception as exc:  # git ausente, sin red, etc.
        logger.warning("update status: %s", exc)
        return {"available": False, "reason": str(exc)}
    return {
        "available": True,
        "root": str(root),
        "current": current,
        "latest": latest,
        "behind": behind,
        "ahead": ahead,
        "dirty": dirty,
        "changes": [line for line in log.splitlines() if line.strip()],
    }


@router.post("/api/javi/update")
async def start_update(request: Request) -> Dict[str, Any]:
    _require_local(request)
    if platform.system() != "Windows":
        raise HTTPException(
            status_code=400, detail="La actualización automática es para Windows"
        )
    # Traer primero el código nuevo, para que se ejecute la última versión
    # del instalador (y no la que había antes de actualizar).
    try:
        _git(["pull", "--ff-only", "origin", "main"], timeout=120)
    except Exception as exc:
        logger.warning(
            "update: git pull previo falló (%s); el script lo reintentará", exc
        )
    script = _repo_root() / "javi" / "setup-javi.ps1"
    if not script.exists():
        raise HTTPException(status_code=404, detail=f"No encuentro {script}")
    cmd = [
        "powershell.exe",
        "-NoExit",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        str(script),
        "-SkipModels",
        "-FromApp",
    ]
    new_console = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
    # La app mete el backend en un "job" de Windows que mata a sus hijos al
    # cerrarse; el actualizador tiene que sobrevivir a eso, así que intenta
    # salirse del job y, si no se permite, arranca igualmente.
    breakaway = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
    try:
        subprocess.Popen(
            cmd, cwd=str(_repo_root()), creationflags=new_console | breakaway
        )
    except OSError:
        subprocess.Popen(cmd, cwd=str(_repo_root()), creationflags=new_console)
    return {"started": True}


__all__ = ["router"]
