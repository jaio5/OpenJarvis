/**
 * Fork de Javi: borrados del store frente a la sincronización (fallo 4 del
 * QA): «Borrar todo» durante un stream y la importación JSON que sustituye
 * el historial.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./conversations-api', () => ({
  fetchConversationSnapshot: vi.fn(),
  putConversation: vi.fn(),
  importConversations: vi.fn(),
  deleteServerConversation: vi.fn(),
}));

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

const g = globalThis as unknown as { localStorage?: MemoryStorage };

const conv = (id: string) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  model: 'm',
  messages: [],
});

const ids = (key: string): string[] => {
  const raw = g.localStorage!.getItem(key);
  return raw ? (JSON.parse(raw) as string[]).sort() : [];
};

function seed(...list: string[]) {
  g.localStorage!.setItem(
    'openjarvis-conversations',
    JSON.stringify({
      version: 1,
      activeId: list[0] ?? null,
      conversations: Object.fromEntries(list.map((id) => [id, conv(id)])),
    }),
  );
}

beforeEach(() => {
  vi.resetModules();
  g.localStorage = new MemoryStorage();
});

afterEach(() => {
  g.localStorage = undefined;
});

async function freshStore() {
  return (await import('./store')).useAppStore;
}

describe('Borrar todo', () => {
  it('se niega mientras hay una respuesta generándose', async () => {
    seed('a', 'b');
    const store = await freshStore();
    store.getState().setStreamState({ isStreaming: true, conversationId: 'a' });
    expect(store.getState().clearAllConversations()).toBe(false);
    expect(store.getState().conversations.map((c) => c.id).sort()).toEqual(['a', 'b']);
    expect(ids('artemisa-conv-sync-deleted')).toEqual([]);
  });

  it('sin stream borra todo y el final de un stream tardío no lo resucita', async () => {
    seed('a', 'b');
    const store = await freshStore();
    expect(store.getState().clearAllConversations()).toBe(true);
    expect(ids('artemisa-conv-sync-deleted')).toEqual(['a', 'b']);
    // Lo que hace useChatSender al terminar (aunque se haya abortado).
    store.getState().updateLastAssistant('a', 'tarde');
    store.getState().syncConversation('a');
    expect(ids('artemisa-conv-sync-deleted')).toEqual(['a', 'b']);
    expect(ids('artemisa-conv-sync-dirty')).toEqual([]);
  });
});

describe('importar un JSON exportado', () => {
  it('las conversaciones sustituidas se borran también en el servidor', async () => {
    seed('a', 'b');
    const store = await freshStore();
    const ok = store.getState().replaceAllConversations({
      version: 1,
      activeId: 'c',
      conversations: { b: conv('b'), c: conv('c') },
    });
    expect(ok).toBe(true);
    expect(store.getState().conversations.map((c) => c.id).sort()).toEqual(['b', 'c']);
    expect(ids('artemisa-conv-sync-deleted')).toEqual(['a']);
    expect(ids('artemisa-conv-sync-dirty')).toEqual(['b', 'c']);
  });

  it('no sustituye nada mientras se genera una respuesta', async () => {
    seed('a');
    const store = await freshStore();
    store.getState().setStreamState({ isStreaming: true, conversationId: 'a' });
    const ok = store.getState().replaceAllConversations({
      version: 1,
      activeId: null,
      conversations: { c: conv('c') },
    });
    expect(ok).toBe(false);
    expect(store.getState().conversations.map((c) => c.id)).toEqual(['a']);
  });
});
