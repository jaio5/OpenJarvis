// Fork de Javi: proyectos en el store y cliente de la API.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MemoryStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

beforeEach(() => {
  vi.resetModules();
  (globalThis as unknown as { localStorage: MemoryStorage }).localStorage = new MemoryStorage();
});

afterEach(() => {
  vi.unstubAllGlobals();
  (globalThis as unknown as { localStorage?: MemoryStorage }).localStorage = undefined;
});

describe('createConversation con proyecto', () => {
  it('guarda el projectId y lo persiste', async () => {
    const { useAppStore } = await import('./store');
    const id = useAppStore.getState().createConversation('m', 'p1');
    const plain = useAppStore.getState().createConversation('m');
    const convs = useAppStore.getState().conversations;
    expect(convs.find((c) => c.id === id)?.projectId).toBe('p1');
    expect(convs.find((c) => c.id === plain)).not.toHaveProperty('projectId');

    vi.resetModules();
    const again = (await import('./store')).useAppStore;
    expect(again.getState().conversations.find((c) => c.id === id)?.projectId).toBe('p1');
  });
});

describe('projects-api', () => {
  it('lista proyectos y sube archivos como multipart', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const body = url.endsWith('/files')
          ? { id: 'f1', name: 'a.txt', size: 3 }
          : { projects: [{ id: 'p1', name: 'Cocina' }] };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const api = await import('./projects-api');
    expect((await api.listProjects())[0].name).toBe('Cocina');
    const f = await api.uploadProjectFile('p1', new File(['abc'], 'a.txt'));
    expect(f.id).toBe('f1');
    expect(calls[1].url).toMatch(/\/v1\/projects\/p1\/files$/);
    expect(calls[1].init?.body).toBeInstanceOf(FormData);
  });

  it('propaga el detalle de error del servidor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'a.exe: binario' }), { status: 422 })),
    );
    const api = await import('./projects-api');
    await expect(api.uploadProjectFile('p1', new File(['x'], 'a.exe'))).rejects.toThrow('a.exe: binario');
  });

  it('formatea tamaños', async () => {
    const { formatBytes } = await import('./projects-api');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
  });
});
