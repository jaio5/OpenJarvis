import { apiFetch } from './api';
import type { ConnectorInfo, SyncStatus, ConnectRequest, ConnectResponse } from '../types/connectors';

// ---------------------------------------------------------------------------
// Connectors API
// ---------------------------------------------------------------------------
//
// Every call here must go through apiFetch() (not a bare fetch()) so the
// Bearer auth header is attached when OPENJARVIS_API_KEY is set -- direct
// fetch() calls silently 401 against an authenticated server, exactly the
// bug apiFetch was introduced to prevent elsewhere (#266). This file was
// missed when that fix landed.

export async function listConnectors(): Promise<ConnectorInfo[]> {
  const res = await apiFetch('/v1/connectors');
  if (!res.ok) throw new Error(`Failed to list connectors: ${res.status}`);
  const data = await res.json();
  return data.connectors || [];
}

export async function getConnector(id: string): Promise<ConnectorInfo> {
  const res = await apiFetch(`/v1/connectors/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`Failed to get connector ${id}: ${res.status}`);
  return res.json();
}

export async function connectSource(id: string, req: ConnectRequest): Promise<ConnectResponse> {
  const res = await apiFetch(`/v1/connectors/${encodeURIComponent(id)}/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    // Surface the backend's actionable detail (e.g. malformed Client ID /
    // Secret) instead of a bare status code so the UI can render it.
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || `Failed to connect ${id}: ${res.status}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Fork de Javi: flujo OAuth de la app de escritorio.
//
// Antes se hacía `window.open(<api>/oauth/start)` y se sondeaba 3 minutos sin
// poder cancelar. En Tauri/WebView2 ese window.open no abre nada (la app se
// «quedaba pillada»), y la redirect URI dependía del host de la API, que no
// coincidía con la que se pide registrar (p. ej. 127.0.0.1:8888 en Spotify).
// Ahora el backend crea una sesión con su servidor de callback en loopback y
// devuelve la URL de autorización; aquí se abre con el navegador del sistema,
// se entrega a la UI para mostrarla/copiarla y se sondea con plazo y
// cancelación (que cierra el servidor y libera el puerto).
// ---------------------------------------------------------------------------

export interface OAuthSession {
  session_id: string;
  connector_id: string;
  provider: string;
  status: 'pending' | 'exchanging' | 'connected' | 'error' | 'cancelled' | 'expired';
  error: string | null;
  auth_url: string;
  redirect_uri: string;
  expires_at: number;
  expires_in: number;
}

async function oauthSessionRequest(id: string, method: 'POST' | 'GET' | 'DELETE', signal?: AbortSignal): Promise<Response> {
  return apiFetch(`/v1/connectors/${encodeURIComponent(id)}/oauth/session`, { method, signal });
}

async function detailOf(res: Response, fallback: string): Promise<string> {
  const err = await res.json().catch(() => ({}));
  return (typeof err?.detail === 'string' && err.detail) || `${fallback} (${res.status})`;
}

export async function startOAuthSession(id: string, signal?: AbortSignal): Promise<OAuthSession> {
  const res = await oauthSessionRequest(id, 'POST', signal);
  if (!res.ok) throw new Error(await detailOf(res, 'No se pudo iniciar la autorización'));
  return res.json();
}

export async function getOAuthSession(id: string, signal?: AbortSignal): Promise<OAuthSession> {
  const res = await oauthSessionRequest(id, 'GET', signal);
  if (!res.ok) throw new Error(await detailOf(res, 'No se pudo consultar la autorización'));
  return res.json();
}

export async function cancelOAuthSession(id: string): Promise<void> {
  try {
    await oauthSessionRequest(id, 'DELETE');
  } catch {
    // Si el backend no responde, la sesión caducará sola.
  }
}

export class OAuthCancelledError extends Error {
  constructor() {
    super('Autorización cancelada.');
    this.name = 'OAuthCancelledError';
  }
}

export interface RunOAuthFlowOptions {
  signal?: AbortSignal;
  /** Se llama con la sesión recién creada y si el navegador se abrió. */
  onSession?: (session: OAuthSession, browserOpened: boolean) => void;
  pollIntervalMs?: number;
  /** Margen sobre `expires_in` antes de rendirse en el cliente. */
  graceMs?: number;
  /** Inyectable para tests. */
  openUrl?: (url: string) => Promise<boolean>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OAuthCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new OAuthCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Ejecuta el flujo OAuth completo de `id` y resuelve cuando el backend
 * confirma el token. Rechaza con un mensaje en español si el usuario deniega
 * el acceso, falla el canje, caduca el plazo o se cancela (`signal`).
 */
export async function runOAuthFlow(id: string, options: RunOAuthFlowOptions = {}): Promise<void> {
  const { signal, onSession, pollIntervalMs = 1500, graceMs = 10000 } = options;
  const openUrl = options.openUrl ?? (await import('./openExternal')).openExternal;

  if (signal?.aborted) throw new OAuthCancelledError();
  const session = await startOAuthSession(id, signal);
  let superseded = false;
  try {
    const opened = await openUrl(session.auth_url);
    onSession?.(session, opened);

    const deadline = Date.now() + session.expires_in * 1000 + graceMs;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs, signal);
      let current: OAuthSession;
      try {
        current = await getOAuthSession(id, signal);
      } catch {
        if (signal?.aborted) throw new OAuthCancelledError();
        // Fallo puntual de red: se reintenta en la siguiente vuelta.
        continue;
      }
      if (current.session_id !== session.session_id) {
        // Otra ventana/pestaña reinició el flujo: no se cancela la suya.
        superseded = true;
        throw new Error('Se inició otra autorización para este conector.');
      }
      if (current.status === 'connected') return;
      if (current.status === 'error') throw new Error(current.error || 'La autorización falló.');
      if (current.status === 'expired') throw new Error(current.error || 'Se agotó el tiempo para autorizar.');
      if (current.status === 'cancelled') throw new OAuthCancelledError();
    }
    throw new Error('Se agotó el tiempo para autorizar. Vuelve a intentarlo.');
  } catch (err) {
    // Cancelar, caducar o fallar libera el puerto de callback del backend.
    if (!superseded) await cancelOAuthSession(id);
    if (signal?.aborted) throw new OAuthCancelledError();
    throw err;
  }
}

export class ConnectorApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ConnectorApiError';
  }
}

export async function disconnectSource(
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetch(`/v1/connectors/${encodeURIComponent(id)}/disconnect`, {
    method: 'POST',
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new ConnectorApiError(
      err.detail || `Failed to disconnect ${id}: ${res.status}`,
      res.status,
    );
  }
}

export interface DisconnectUntilCompleteOptions {
  signal?: AbortSignal;
  retryDelayMs?: number;
  onPending?: (message: string) => void;
}

function waitForDisconnectRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Disconnect cancelled', 'AbortError'));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', handleAbort);
      resolve();
    }, delayMs);
    const handleAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Disconnect cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', handleAbort, { once: true });
  });
}

/**
 * Finish a disconnect even when the backend first returns 409 while an active
 * sync is stopping. The server deliberately keeps credentials and indexed
 * data intact until that worker exits; retrying is what completes cleanup.
 */
export async function disconnectSourceUntilComplete(
  id: string,
  {
    signal,
    retryDelayMs = 1500,
    onPending,
  }: DisconnectUntilCompleteOptions = {},
): Promise<void> {
  while (true) {
    try {
      await disconnectSource(id, signal);
      return;
    } catch (err) {
      if (!(err instanceof ConnectorApiError) || err.status !== 409) {
        throw err;
      }
      onPending?.(err.message);
      await waitForDisconnectRetry(retryDelayMs, signal);
    }
  }
}

export async function getSyncStatus(id: string): Promise<SyncStatus> {
  const res = await apiFetch(`/v1/connectors/${encodeURIComponent(id)}/sync`);
  if (!res.ok) throw new Error(`Failed to get sync status for ${id}: ${res.status}`);
  return res.json();
}

export async function triggerSync(id: string): Promise<{ connector_id: string; chunks_indexed: number; status: string }> {
  const res = await apiFetch(`/v1/connectors/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || `Sync failed: ${res.status}`);
  }
  return res.json();
}
