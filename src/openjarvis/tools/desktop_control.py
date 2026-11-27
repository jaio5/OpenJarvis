"""Control del escritorio (fork de Javi): ver la pantalla y usar ratón/teclado.

Herramientas que da a Jarvis:

* ``desktop_screenshot``   captura la pantalla; si hay un modelo de visión
                           configurado (rol ``vision`` en model_roles.toml)
                           la describe en texto.
* ``desktop_windows``      lista las ventanas abiertas.
* ``desktop_focus``        trae una ventana al frente por su título.
* ``desktop_elements``     lista los controles (botones, campos, menús) de la
                           ventana activa con sus coordenadas. Así un modelo
                           sin visión puede saber dónde hacer clic.
* ``desktop_click``        clic en unas coordenadas o en un control por nombre.
* ``desktop_type``         escribe texto donde esté el foco.
* ``desktop_keys``         pulsa teclas o atajos (``ctrl+c``, ``win+r``…).
* ``desktop_scroll``       hace scroll.
* ``desktop_open``         abre una aplicación, archivo, carpeta o URL.

Las acciones de escritorio no piden confirmación por defecto (la propia
petición de Javi es el permiso). Con ``JARVIS_DESKTOP_CONFIRM=1`` cada clic,
texto o apertura pasa antes por la campana de aprobaciones de la app.

Dependencias: ``uv sync --extra desktop-control`` (pyautogui, mss, pillow y,
en Windows, pywinauto).
"""

from __future__ import annotations

import base64
import json
import logging
import os
import platform
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from openjarvis.core.registry import ToolRegistry
from openjarvis.core.types import ToolResult
from openjarvis.tools._stubs import BaseTool, ToolSpec

logger = logging.getLogger(__name__)

_IS_WINDOWS = platform.system() == "Windows"


def _set_dpi_aware() -> None:
    """Make screenshots, UI coordinates and clicks use the same pixels.

    With Windows display scaling (125 %, 150 %…) a non-DPI-aware process gets
    scaled coordinates from some APIs and physical ones from others.
    """
    if not _IS_WINDOWS:
        return
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # type: ignore[attr-defined]
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()  # type: ignore[attr-defined]
        except Exception:
            pass


_set_dpi_aware()


def _confirm_actions() -> bool:
    # Por defecto no pide confirmación: si Javi pide "abre X" o "haz clic en Y",
    # esa petición ya es el permiso. JARVIS_DESKTOP_CONFIRM=1 la activa (la
    # aprobación llega a la campana de la app). PowerShell y escribir archivos
    # siguen pidiendo siempre aprobación.
    value = os.environ.get("JARVIS_DESKTOP_CONFIRM", "0").strip().lower()
    return value in ("1", "true", "yes", "si", "sí")


def _ok(name: str, content: str, **meta: Any) -> ToolResult:
    return ToolResult(tool_name=name, content=content, success=True, metadata=meta)


def _fail(name: str, content: str) -> ToolResult:
    return ToolResult(tool_name=name, content=content, success=False)


def _pyautogui():
    import pyautogui  # type: ignore[import-not-found]

    pyautogui.FAILSAFE = True  # ratón a la esquina superior izquierda = parar
    pyautogui.PAUSE = 0.05
    return pyautogui


def _screens_dir() -> Path:
    try:
        from openjarvis.core.paths import get_config_dir

        base = Path(get_config_dir())
    except Exception:
        base = Path.home() / ".openjarvis"
    d = base / "screens"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _vision_model() -> str:
    try:
        from openjarvis.server import auto_model

        auto_model._CONFIG.refresh()
        return auto_model._CONFIG.roles.get("vision", "")
    except Exception:
        return ""


def _ollama_host() -> str:
    host = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").strip()
    if not host.startswith("http"):
        host = "http://" + host
    return host.rstrip("/")


def _describe_image(png: bytes, question: str) -> Optional[str]:
    model = _vision_model()
    if not model:
        return None
    try:
        import httpx

        resp = httpx.post(
            f"{_ollama_host()}/api/generate",
            json={
                "model": model,
                "prompt": question,
                "images": [base64.b64encode(png).decode()],
                "stream": False,
            },
            timeout=180.0,
        )
        resp.raise_for_status()
        return str(resp.json().get("response", "")).strip() or None
    except Exception as exc:
        logger.warning("desktop_screenshot: fallo al describir con %s: %s", model, exc)
        return None


# ---------------------------------------------------------------------------
# Ver
# ---------------------------------------------------------------------------


@ToolRegistry.register("desktop_screenshot")
class DesktopScreenshotTool(BaseTool):
    tool_id = "desktop_screenshot"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_screenshot",
            description=(
                "Take a screenshot of the user's screen. Returns the screen size,"
                " the saved file path and, if a vision model is configured, a"
                " text description of what is visible. Use `question` to ask"
                " something specific about the screen."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "What to look for on screen (optional).",
                    },
                    "monitor": {
                        "type": "integer",
                        "description": "Monitor number, 1 = primary (default 1).",
                    },
                },
            },
            category="desktop",
            timeout_seconds=200.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        try:
            import mss  # type: ignore[import-not-found]
            import mss.tools  # type: ignore[import-not-found]
        except ImportError:
            return _fail(
                self.tool_id, "Falta 'mss'. Ejecuta: uv sync --extra desktop-control"
            )
        monitor = int(params.get("monitor") or 1)
        with mss.mss() as sct:
            mons = sct.monitors
            if monitor < 1 or monitor >= len(mons):
                monitor = 1
            shot = sct.grab(mons[monitor])
            png = mss.tools.to_png(shot.rgb, shot.size)
        path = _screens_dir() / f"screen-{time.strftime('%Y%m%d-%H%M%S')}.png"
        path.write_bytes(png)
        question = params.get("question") or (
            "Describe en español lo que se ve en esta captura de pantalla:"
            " ventanas abiertas, textos importantes, botones y su posición"
            " aproximada (en píxeles si puedes)."
        )
        desc = _describe_image(png, str(question))
        parts = [
            f"Pantalla {monitor}: {shot.size[0]}x{shot.size[1]} px.",
            f"Captura guardada en: {path}",
        ]
        if desc:
            parts.append("Descripción: " + desc)
        else:
            parts.append(
                "No hay modelo de visión configurado; usa desktop_elements"
                " para ver los controles de la ventana activa."
            )
        return _ok(self.tool_id, "\n".join(parts), path=str(path))


@ToolRegistry.register("desktop_windows")
class DesktopWindowsTool(BaseTool):
    tool_id = "desktop_windows"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_windows",
            description="List the titles of the open windows on the user's PC.",
            parameters={"type": "object", "properties": {}},
            category="desktop",
        )

    def execute(self, **params: Any) -> ToolResult:
        titles = _window_titles()
        if titles is None:
            return _fail(
                self.tool_id, "Listar ventanas solo está disponible en Windows."
            )
        return _ok(self.tool_id, "\n".join(titles) or "(sin ventanas visibles)")


def _window_titles() -> Optional[List[str]]:
    if not _IS_WINDOWS:
        return None
    try:
        from pywinauto import Desktop  # type: ignore[import-not-found]

        wins = Desktop(backend="uia").windows()
        out = []
        for w in wins:
            try:
                t = w.window_text().strip()
                if t and w.is_visible():
                    out.append(t)
            except Exception:
                continue
        return out
    except ImportError:
        return ["(falta pywinauto: uv sync --extra desktop-control)"]


@ToolRegistry.register("desktop_focus")
class DesktopFocusTool(BaseTool):
    tool_id = "desktop_focus"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_focus",
            description="Bring a window to the front by (part of) its title.",
            parameters={
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "Text in the window title.",
                    }
                },
                "required": ["title"],
            },
            category="desktop",
        )

    def execute(self, **params: Any) -> ToolResult:
        if not _IS_WINDOWS:
            return _fail(self.tool_id, "Solo disponible en Windows.")
        title = str(params.get("title", "")).lower()
        try:
            from pywinauto import Desktop  # type: ignore[import-not-found]

            for w in Desktop(backend="uia").windows():
                try:
                    if title in w.window_text().lower() and w.is_visible():
                        w.set_focus()
                        return _ok(
                            self.tool_id, f"Ventana al frente: {w.window_text()}"
                        )
                except Exception:
                    continue
        except ImportError:
            return _fail(
                self.tool_id, "Falta pywinauto: uv sync --extra desktop-control"
            )
        return _fail(self.tool_id, f"No encuentro ninguna ventana con '{title}'.")


def _foreground_elements(
    limit: int = 150, filter_text: str = ""
) -> List[Dict[str, Any]]:
    from pywinauto import Desktop  # type: ignore[import-not-found]

    desktop = Desktop(backend="uia")
    win = None
    try:
        import ctypes

        hwnd = ctypes.windll.user32.GetForegroundWindow()  # type: ignore[attr-defined]
        win = desktop.window(handle=hwnd)
    except Exception:
        wins = desktop.windows()
        win = wins[0] if wins else None
    if win is None:
        return []
    out: List[Dict[str, Any]] = []
    interesting = {
        "Button",
        "Edit",
        "MenuItem",
        "Hyperlink",
        "ListItem",
        "TabItem",
        "CheckBox",
        "RadioButton",
        "ComboBox",
        "TreeItem",
        "Document",
        "Text",
    }
    ft = filter_text.lower()
    for el in win.descendants():
        try:
            info = el.element_info
            ctype = info.control_type or ""
            name = (info.name or "").strip()
            if ctype not in interesting or not name:
                continue
            if ft and ft not in name.lower():
                continue
            r = info.rectangle
            if r.width() <= 0 or r.height() <= 0:
                continue
            out.append(
                {
                    "name": name[:80],
                    "type": ctype,
                    "x": int(r.left + r.width() / 2),
                    "y": int(r.top + r.height() / 2),
                }
            )
            if len(out) >= limit:
                break
        except Exception:
            continue
    return out


@ToolRegistry.register("desktop_elements")
class DesktopElementsTool(BaseTool):
    tool_id = "desktop_elements"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_elements",
            description=(
                "List clickable controls (buttons, fields, menus, links) of the"
                " active window with their screen coordinates. Use it before"
                " desktop_click to know where to click."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "filter": {
                        "type": "string",
                        "description": "Only controls whose name contains this text.",
                    }
                },
            },
            category="desktop",
            timeout_seconds=60.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        if not _IS_WINDOWS:
            return _fail(self.tool_id, "Solo disponible en Windows.")
        try:
            els = _foreground_elements(filter_text=str(params.get("filter") or ""))
        except ImportError:
            return _fail(
                self.tool_id, "Falta pywinauto: uv sync --extra desktop-control"
            )
        if not els:
            return _ok(self.tool_id, "No he encontrado controles en la ventana activa.")
        return _ok(self.tool_id, json.dumps(els, ensure_ascii=False))


# ---------------------------------------------------------------------------
# Actuar
# ---------------------------------------------------------------------------


@ToolRegistry.register("desktop_click")
class DesktopClickTool(BaseTool):
    tool_id = "desktop_click"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_click",
            description=(
                "Click on the user's screen, either at x/y coordinates or on a"
                " control of the active window by its visible name."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "x": {"type": "integer"},
                    "y": {"type": "integer"},
                    "element": {
                        "type": "string",
                        "description": "Visible name of the control to click.",
                    },
                    "button": {"type": "string", "enum": ["left", "right", "middle"]},
                    "double": {"type": "boolean"},
                },
            },
            category="desktop",
            requires_confirmation=_confirm_actions(),
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        try:
            pg = _pyautogui()
        except ImportError:
            return _fail(
                self.tool_id, "Falta pyautogui: uv sync --extra desktop-control"
            )
        x, y = params.get("x"), params.get("y")
        element = params.get("element")
        if element and _IS_WINDOWS:
            try:
                matches = _foreground_elements(filter_text=str(element))
            except ImportError:
                matches = []
            exact = [m for m in matches if m["name"].lower() == str(element).lower()]
            target = (exact or matches or [None])[0]
            if target is None:
                return _fail(
                    self.tool_id, f"No veo ningún control llamado '{element}'."
                )
            x, y = target["x"], target["y"]
        if x is None or y is None:
            return _fail(self.tool_id, "Indica x e y, o el nombre del control.")
        button = str(params.get("button") or "left")
        clicks = 2 if params.get("double") else 1
        pg.click(int(x), int(y), clicks=clicks, button=button)
        return _ok(self.tool_id, f"Clic {button} x{clicks} en ({x}, {y}).")


@ToolRegistry.register("desktop_type")
class DesktopTypeTool(BaseTool):
    tool_id = "desktop_type"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_type",
            description=(
                "Type text where the keyboard focus is. Set `enter` to press"
                " Enter afterwards."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "enter": {"type": "boolean"},
                },
                "required": ["text"],
            },
            category="desktop",
            requires_confirmation=_confirm_actions(),
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        text = str(params.get("text", ""))
        try:
            pg = _pyautogui()
        except ImportError:
            return _fail(
                self.tool_id, "Falta pyautogui: uv sync --extra desktop-control"
            )
        if text.isascii():
            pg.write(text, interval=0.01)
        else:
            # Acentos y ñ: pegar desde el portapapeles es lo más fiable.
            _paste(text, pg)
        if params.get("enter"):
            pg.press("enter")
        return _ok(self.tool_id, f"Escrito ({len(text)} caracteres).")


def _paste(text: str, pg: Any) -> None:
    if _IS_WINDOWS:
        p = subprocess.run(
            ["powershell", "-NoProfile", "-Command", "$input | Set-Clipboard"],
            input=text,
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=10,
        )
        if p.returncode == 0:
            pg.hotkey("ctrl", "v")
            return
    pg.write(text, interval=0.01)


@ToolRegistry.register("desktop_keys")
class DesktopKeysTool(BaseTool):
    tool_id = "desktop_keys"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_keys",
            description=(
                "Press a key or a shortcut, e.g. 'enter', 'esc', 'ctrl+c',"
                " 'alt+tab', 'win+d', 'ctrl+shift+esc', 'volumeup', 'playpause'."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "keys": {"type": "string"},
                    "repeat": {"type": "integer"},
                },
                "required": ["keys"],
            },
            category="desktop",
            requires_confirmation=_confirm_actions(),
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        keys = str(params.get("keys", "")).strip().lower()
        if not keys:
            return _fail(self.tool_id, "Indica las teclas.")
        try:
            pg = _pyautogui()
        except ImportError:
            return _fail(
                self.tool_id, "Falta pyautogui: uv sync --extra desktop-control"
            )
        repeat = max(1, min(int(params.get("repeat") or 1), 50))
        combo = [k.strip().replace("windows", "win") for k in keys.split("+")]
        for _ in range(repeat):
            if len(combo) == 1:
                pg.press(combo[0])
            else:
                pg.hotkey(*combo)
        return _ok(self.tool_id, f"Pulsado: {keys} x{repeat}.")


@ToolRegistry.register("desktop_scroll")
class DesktopScrollTool(BaseTool):
    tool_id = "desktop_scroll"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_scroll",
            description="Scroll up (positive) or down (negative) at an optional x/y.",
            parameters={
                "type": "object",
                "properties": {
                    "amount": {
                        "type": "integer",
                        "description": "Wheel clicks; +up / -down.",
                    },
                    "x": {"type": "integer"},
                    "y": {"type": "integer"},
                },
                "required": ["amount"],
            },
            category="desktop",
        )

    def execute(self, **params: Any) -> ToolResult:
        try:
            pg = _pyautogui()
        except ImportError:
            return _fail(
                self.tool_id, "Falta pyautogui: uv sync --extra desktop-control"
            )
        amount = int(params.get("amount") or 0)
        x, y = params.get("x"), params.get("y")
        if x is not None and y is not None:
            pg.scroll(amount * 120, x=int(x), y=int(y))
        else:
            pg.scroll(amount * 120)
        return _ok(self.tool_id, f"Scroll {amount}.")


@ToolRegistry.register("desktop_open")
class DesktopOpenTool(BaseTool):
    tool_id = "desktop_open"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_open",
            description=(
                "Open an application, file, folder or URL on the user's PC."
                " For apps, use the name as in the Start menu (e.g. 'Spotify',"
                " 'Visual Studio Code', 'REAPER', 'Calculadora')."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "App name, path or URL to open.",
                    }
                },
                "required": ["target"],
            },
            category="desktop",
            requires_confirmation=_confirm_actions(),
            required_capabilities=["code:execute"],
        )

    def execute(self, **params: Any) -> ToolResult:
        target = str(params.get("target", "")).strip()
        if not target:
            return _fail(self.tool_id, "Indica qué abrir.")
        if not _IS_WINDOWS:
            opener = "open" if platform.system() == "Darwin" else "xdg-open"
            subprocess.Popen([opener, target])
            return _ok(self.tool_id, f"Abriendo {target}.")
        looks_like_path = "://" in target or os.path.exists(os.path.expandvars(target))
        if looks_like_path:
            os.startfile(os.path.expandvars(target))  # type: ignore[attr-defined]
            return _ok(self.tool_id, f"Abriendo {target}.")
        # Buscar la app en el menú Inicio (accesos directos .lnk) y lanzarla.
        script = (
            "$n=$env:JARVIS_OPEN_TARGET;"
            '$dirs=@("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",'
            '"$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs");'
            "$l=Get-ChildItem $dirs -Recurse -Filter *.lnk "
            "-ErrorAction SilentlyContinue|"
            'Where-Object {$_.BaseName -like "*$n*"}|Sort-Object {$_.BaseName.Length}|'
            "Select-Object -First 1;"
            "if($l){Start-Process $l.FullName;Write-Output $l.BaseName}"
            'else{$a=Get-StartApps|Where-Object {$_.Name -like "*$n*"}|'
            "Select-Object -First 1;"
            'if($a){Start-Process ("shell:AppsFolder\\"+$a.AppID);Write-Output $a.Name}'
            "else{Start-Process $n -ErrorAction Stop;Write-Output $n}}"
        )
        try:
            p = subprocess.run(
                ["powershell", "-NoProfile", "-Command", script],
                env={**os.environ, "JARVIS_OPEN_TARGET": target},
                capture_output=True,
                text=True,
                timeout=30,
            )
        except Exception as exc:
            return _fail(self.tool_id, f"No he podido abrir '{target}': {exc}")
        if p.returncode != 0:
            return _fail(
                self.tool_id, f"No encuentro '{target}'. {p.stderr.strip()[:300]}"
            )
        return _ok(self.tool_id, f"Abriendo {p.stdout.strip() or target}.")


__all__ = [
    "DesktopClickTool",
    "DesktopElementsTool",
    "DesktopFocusTool",
    "DesktopKeysTool",
    "DesktopOpenTool",
    "DesktopScreenshotTool",
    "DesktopScrollTool",
    "DesktopTypeTool",
    "DesktopWindowsTool",
]
