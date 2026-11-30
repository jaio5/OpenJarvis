# Artemisa — fork de Javi

Este fork de [open-jarvis/OpenJarvis](https://github.com/open-jarvis/OpenJarvis) añade:

| Qué | Dónde |
| --- | --- |
| Tema corporativo cyberpunk (negro y rojo, Rajdhani + Share Tech Mono) | `frontend/src/styles/corpo-theme.css` |
| Modelo `auto`: elige modelo según la tarea (código, razonar, visión, rápido, general) | `src/openjarvis/server/auto_model.py` |
| Control del escritorio: capturas, ventanas, clic, teclado, abrir apps | `src/openjarvis/tools/desktop_control.py` |
| Navegador visible por defecto | `src/openjarvis/tools/browser.py` |
| Voz activada de serie (micro, lectura y autolectura) | `frontend/src/lib/store.ts` |
| App "Artemisa" (nombre e icono propios) independiente de la oficial, sin autoactualizar desde el original | `frontend/src-tauri/tauri.conf.json` |
| Configuración, personalidad e instalador | `javi/` |
| Modelos en la nube de OpenCode Zen y Go (clave en Ajustes o sesión de OpenCode del PC); `auto` solo los usa si un rol de `model_roles.toml` los nombra, y vuelve a lo local si fallan | `src/openjarvis/engine/opencode.py`, `server/opencode_routes.py` |
| Adjuntar imágenes y archivos (clip, pegar o arrastrar): imágenes al modelo de visión, PDF/DOCX/texto/código como `<documento>` | `server/attachments_router.py`, `frontend/src/lib/attachments.ts` |
| Botón «Pensar»: razonamiento del modelo, plegado en la respuesta | `engine/_base.py` (`THINK_MODE`), `Chat/MessageBubble.tsx` |
| Artefactos: panel lateral con vista previa de HTML, SVG, mermaid, markdown y código (iframe aislado y sin red) | `frontend/src/lib/artifacts.ts`, `Chat/ArtifactPanel.tsx`, `javi/SOUL.md` |
| Proyectos: instrucciones y archivos propios; los chats del proyecto los reciben | `server/projects_router.py`, `frontend/src/pages/ProjectPage.tsx` |
| Chats guardados en el servidor (con caché local), editar y regenerar con versiones ← 1/2 →, renombrar, buscar dentro de los mensajes y exportar a Markdown | `server/conversations_router.py`, `frontend/src/lib/useChatSender.ts`, `lib/branches.ts`, `lib/conversation-sync.ts` |
| `auto` manda lo difícil a OpenCode Go (sección `[cloud]` de `model_roles.toml`) y lo demás a local; nunca a la nube con adjuntos, en proyectos privados ni con la memoria personal; etiqueta del modelo que respondió | `server/auto_model.py` (`decide`), `Chat/XRayFooter.tsx` |
| Conectores OAuth (Spotify, Google, Strava) abren el navegador del sistema, con «Copiar enlace», cuenta atrás y «Cancelar» | `connectors/oauth_session.py`, `frontend/src/lib/openExternal.ts`, `components/connectors/OAuthPanels.tsx` |
| Conectores MCP desde Ajustes (añadir, probar, importar de OpenCode), con recarga en caliente y aprobación en la campana | `server/mcp_routes.py`, `mcp/app_store.py`, `components/McpConnectors.tsx` |

## Instalar

En PowerShell (sin administrador):

```powershell
irm https://raw.githubusercontent.com/jaio5/OpenJarvis/main/javi/setup-javi.ps1 | iex
```

Deja el código en `%USERPROFILE%\Projects\OpenJarvis`, la configuración en
`%USERPROFILE%\.openjarvis` y un acceso directo **Artemisa** en el escritorio.

## Ajustes del día a día

- **Modelos por tarea:** `%USERPROFILE%\.openjarvis\model_roles.toml`. Se relee al guardar.
- **Descargar modelos nuevos:** desde la app (ajustes de modelos) o en una terminal:
  - Ollama: `ollama pull deepseek-r1:14b`, `ollama pull glm4:9b`, `ollama pull qwen3:30b`…
  - Hugging Face (GGUF cuantizado): `ollama pull hf.co/bartowski/Qwen2.5-Coder-14B-Instruct-GGUF:Q4_K_M`
  - Ojo: los modelos sin "tool calling" (p. ej. `deepseek-r1`) sirven para pensar pero no para controlar el PC.
- **Personalidad:** `%USERPROFILE%\.openjarvis\SOUL.md`.
- **Voz:** `[speech]` en `config.toml` (`voice_id`, `voice_speed`, modelo de Whisper).
- **Que no pida confirmación al hacer clic o escribir:** variable de entorno `JARVIS_DESKTOP_CONFIRM=0`.
  Los comandos de shell siguen pidiendo permiso.
- **Navegador invisible:** `JARVIS_BROWSER_HEADLESS=1`.
- **Quitar el tema:** en la consola de la app, `localStorage.setItem('jarvis-corpo','off')`.

## Desarrollar

```powershell
cd $HOME\Projects\OpenJarvis
uv run jarvis serve                 # backend
cd frontend; npx npm@11.19.0 run dev  # interfaz con recarga en caliente (http://localhost:5173)
npx npm@11.19.0 run tauri -- build --bundles nsis   # recompilar la app
```

Traer novedades del original: `git fetch upstream && git merge upstream/main`.

## Nombre e icono

La app se llama **Artemisa**. El emblema (sello con la luna creciente y la
flecha y el texto "ARTEMISA · SISTEMA PERSONAL", rojo sobre negro) es original; la fuente está en
`frontend/src-tauri/icons/icon.png`. Para cambiarlo, sustituye esa imagen por
otra de 1024×1024 y ejecuta `npx tauri icon ruta\a\imagen.png -o src-tauri/icons`
en `frontend`.
