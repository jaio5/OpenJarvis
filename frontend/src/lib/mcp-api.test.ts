import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Fork de Javi: cliente de conectores MCP.

const fetchMock = vi.fn<typeof fetch>();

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
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
  (globalThis as unknown as { localStorage: MemoryStorage }).localStorage = new MemoryStorage();
  localStorage.setItem('openjarvis-settings', JSON.stringify({ apiKey: 'sk-local-123' }));
});

afterEach(() => {
  (globalThis as unknown as { localStorage?: MemoryStorage }).localStorage = undefined;
});

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('mcp-api', () => {
  it('parseEnvLines lee CLAVE=valor e ignora comentarios', async () => {
    const { parseEnvLines } = await import('./mcp-api');
    expect(parseEnvLines('A=1\n# nota\n\nB = x=y\r\nmal')).toEqual({ A: '1', B: ' x=y' });
  });

  it('splitArgs respeta comillas', async () => {
    const { splitArgs } = await import('./mcp-api');
    expect(splitArgs('-y "con espacio" \'otro valor\' --flag')).toEqual([
      '-y',
      'con espacio',
      'otro valor',
      '--flag',
    ]);
  });

  it('describeReload avisa si hay que reiniciar', async () => {
    const { describeReload } = await import('./mcp-api');
    expect(describeReload({ reloaded: false, restart_required: true })).toMatch(/Reinicia/);
    expect(describeReload({ reloaded: true, restart_required: false, tools: 3 })).toMatch(/3 herramientas/);
    expect(describeReload(null)).toBeNull();
  });

  it('usa apiFetch (con autenticación) y codifica el nombre', async () => {
    fetchMock.mockResolvedValue(okJson({ ok: true, tools: [] }));
    const { testMcpServer } = await import('./mcp-api');
    await testMcpServer('mi servidor');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toContain('/v1/mcp/servers/mi%20servidor/test');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-local-123');
  });

  it('propaga el detalle de error del servidor', async () => {
    fetchMock.mockResolvedValue(okJson({ detail: 'Ya existe un conector «x»' }, 409));
    const { addMcpServer } = await import('./mcp-api');
    await expect(addMcpServer({ name: 'x', command: 'npx' })).rejects.toThrow('Ya existe');
  });
});
