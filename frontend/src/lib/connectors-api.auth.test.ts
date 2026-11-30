import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Regression: every call in connectors-api.ts must go through apiFetch()
// (not a bare fetch()) so the Bearer auth header is attached when
// OPENJARVIS_API_KEY is set. Direct fetch() calls silently 401 against an
// authenticated server -- the same bug class #266 fixed in api.ts, which
// this file was missed by. Confirmed live: with a real server + API key
// configured, /v1/connectors 401'd from the browser while every other
// endpoint (which already went through apiFetch) worked.

const SETTINGS_KEY = 'openjarvis-settings';
const fetchMock = vi.fn<typeof fetch>();

// Minimal in-memory localStorage stub so the helpers can run under node
// (no jsdom dependency) -- mirrors api.auth.test.ts.
class MemoryStorage {
  private store = new Map<string, string>();
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, String(v));
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-anon-key');
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
  (globalThis as unknown as { localStorage: MemoryStorage }).localStorage =
    new MemoryStorage();
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ apiKey: 'sk-local-123' }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  (globalThis as unknown as { localStorage?: MemoryStorage }).localStorage =
    undefined;
});

async function freshConnectorsApi() {
  // Re-import to pick up the current localStorage stub.
  return await import('./connectors-api');
}

function okJson(body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function authHeaderSent(): string | undefined {
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit?];
  const headers = init?.headers as Record<string, string> | undefined;
  return headers?.Authorization;
}

describe('connectors-api sends the Bearer auth header', () => {
  it('listConnectors', async () => {
    fetchMock.mockResolvedValue(okJson({ connectors: [] }));
    const { listConnectors } = await freshConnectorsApi();
    await listConnectors();
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

  it('getConnector', async () => {
    fetchMock.mockResolvedValue(okJson({}));
    const { getConnector } = await freshConnectorsApi();
    await getConnector('gmail');
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

  it('connectSource', async () => {
    fetchMock.mockResolvedValue(okJson({}));
    const { connectSource } = await freshConnectorsApi();
    await connectSource('gmail', {});
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

  it('disconnectSource', async () => {
    fetchMock.mockResolvedValue(okJson({}));
    const { disconnectSource } = await freshConnectorsApi();
    await disconnectSource('gmail');
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

  it('disconnectSource surfaces a 409 with its actionable backend detail', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: "Sync for 'gmail' is still stopping; indexed content was not purged",
        }),
        {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    const { ConnectorApiError, disconnectSource } = await freshConnectorsApi();

    await expect(disconnectSource('gmail')).rejects.toEqual(
      expect.objectContaining({
        name: ConnectorApiError.name,
        status: 409,
        message: expect.stringContaining('still stopping'),
      }),
    );
  });

  it('keeps a pending disconnect active and retries until cleanup succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'Sync is still stopping' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(okJson({ status: 'disconnected' }));
    const onPending = vi.fn();
    const { disconnectSourceUntilComplete } = await freshConnectorsApi();

    await disconnectSourceUntilComplete('gmail', {
      retryDelayMs: 0,
      onPending,
    });

    expect(onPending).toHaveBeenCalledOnce();
    expect(onPending).toHaveBeenCalledWith('Sync is still stopping');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('getSyncStatus', async () => {
    fetchMock.mockResolvedValue(okJson({}));
    const { getSyncStatus } = await freshConnectorsApi();
    await getSyncStatus('gmail');
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

  it('triggerSync', async () => {
    fetchMock.mockResolvedValue(okJson({}));
    const { triggerSync } = await freshConnectorsApi();
    await triggerSync('gmail');
    expect(authHeaderSent()).toBe('Bearer sk-local-123');
  });

});

// Fork de Javi: flujo OAuth por sesión (sin window.open, con cancelación).
describe('runOAuthFlow', () => {
  const session = (status: string, extra: Record<string, unknown> = {}) => ({
    session_id: 's1',
    connector_id: 'spotify',
    provider: 'spotify',
    status,
    error: null,
    auth_url: 'https://accounts.spotify.com/authorize?client_id=cid&state=x',
    redirect_uri: 'http://127.0.0.1:8888/callback',
    expires_at: Date.now() / 1000 + 300,
    expires_in: 300,
    ...extra,
  });

  function calls(): Array<[string, string]> {
    return fetchMock.mock.calls.map(([url, init]) => [
      String(url),
      (init as RequestInit | undefined)?.method ?? 'GET',
    ]);
  }

  it('opens the auth URL externally, shows it, and resolves once connected', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(okJson(session('pending')))
        .mockResolvedValueOnce(okJson(session('pending')))
        .mockResolvedValueOnce(okJson(session('connected')));
      const { runOAuthFlow } = await freshConnectorsApi();
      const openUrl = vi.fn(async () => false);
      const onSession = vi.fn();

      let resolved = false;
      const flow = runOAuthFlow('spotify', { openUrl, onSession, pollIntervalMs: 1000 }).then(() => {
        resolved = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await flow;

      expect(resolved).toBe(true);
      expect(openUrl).toHaveBeenCalledWith(session('pending').auth_url);
      // Aunque el navegador no se abra, la UI recibe el enlace para copiarlo.
      expect(onSession).toHaveBeenCalledWith(expect.objectContaining({ auth_url: session('pending').auth_url }), false);
      expect(authHeaderSent()).toBe('Bearer sk-local-123');
      expect(calls()[0]).toEqual([expect.stringContaining('/v1/connectors/spotify/oauth/session'), 'POST']);
      expect(calls().some(([, m]) => m === 'DELETE')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelling aborts the poll and releases the backend session', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(okJson(session('pending')))
        .mockResolvedValue(okJson({ cancelled: true }));
      const { runOAuthFlow, OAuthCancelledError } = await freshConnectorsApi();
      const controller = new AbortController();
      const flow = runOAuthFlow('spotify', { signal: controller.signal, openUrl: async () => true });
      const outcome = flow.catch((err) => err);
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      const err = await outcome;

      expect(err).toBeInstanceOf(OAuthCancelledError);
      expect(calls().at(-1)).toEqual([expect.stringContaining('/oauth/session'), 'DELETE']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces the provider error (e.g. a redirect URI mismatch)', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(okJson(session('pending')))
        .mockResolvedValueOnce(okJson(session('error', { error: 'INVALID_CLIENT: Invalid redirect URI' })))
        .mockResolvedValue(okJson({ cancelled: false }));
      const { runOAuthFlow } = await freshConnectorsApi();
      const outcome = runOAuthFlow('spotify', { openUrl: async () => true, pollIntervalMs: 500 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(500);
      const err = await outcome;
      expect((err as Error).message).toContain('Invalid redirect URI');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the session expiry instead of spinning forever', async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(okJson(session('pending', { expires_in: 2 })))
        .mockResolvedValue(okJson(session('pending', { expires_in: 0 })));
      const { runOAuthFlow } = await freshConnectorsApi();
      const outcome = runOAuthFlow('spotify', { openUrl: async () => true, pollIntervalMs: 500, graceMs: 0 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(3000);
      const err = await outcome;
      expect((err as Error).message).toMatch(/agotó el tiempo/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the backend detail when credentials are missing', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Faltan las credenciales de la app de Spotify.' }), { status: 400 }));
    const { runOAuthFlow } = await freshConnectorsApi();
    await expect(runOAuthFlow('spotify', { openUrl: async () => true })).rejects.toThrow('Faltan las credenciales');
  });
});
