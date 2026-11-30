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
  (globalThis as unknown as { localStorage?: MemoryStorage }).localStorage = undefined;
});

async function freshStore() {
  return (await import('./store')).useAppStore;
}

const user = (id: string, parentId?: string | null) => ({
  id,
  role: 'user' as const,
  content: id,
  timestamp: 1,
  ...(parentId !== undefined ? { parentId } : {}),
});
const reply = (id: string, parentId?: string | null) => ({
  id,
  role: 'assistant' as const,
  content: '',
  timestamp: 1,
  ...(parentId !== undefined ? { parentId } : {}),
});

describe('ramas en el store', () => {
  it('regenerar y editar crean versiones; messages es la rama activa', async () => {
    const store = await freshStore();
    const id = store.getState().createConversation('m');
    const s = () => store.getState();
    s().addMessage(id, user('u1'));
    s().addMessage(id, reply('a1'));
    s().updateLastAssistant(id, 'primera');
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1']);

    // Regenerar: hermana de a1.
    s().addMessage(id, reply('a1b', 'u1'));
    s().updateLastAssistant(id, 'segunda');
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1b']);
    expect(s().messages[1].content).toBe('segunda');

    // Volver a la primera versión: la respuesta no se ha tocado.
    s().switchBranch(id, 'a1');
    expect(s().messages.map((m) => m.content)).toEqual(['u1', 'primera']);

    // Editar u1: rama nueva desde la raíz.
    s().addMessage(id, user('u1e', null));
    s().addMessage(id, reply('a1e'));
    expect(s().messages.map((m) => m.id)).toEqual(['u1e', 'a1e']);
    const conv = s().conversations.find((c) => c.id === id)!;
    expect(conv.messages).toHaveLength(5);
    expect(conv.activeLeafId).toBe('a1e');
  });

  it('un chat antiguo (lista lineal) se sigue viendo igual y admite ramas', async () => {
    localStorage.setItem(
      'openjarvis-conversations',
      JSON.stringify({
        version: 1,
        activeId: 'old',
        conversations: {
          old: {
            id: 'old',
            title: 'Viejo',
            createdAt: 1,
            updatedAt: 1,
            model: 'm',
            messages: [user('u1'), { ...reply('a1'), content: 'hola' }, user('u2'), reply('a2')],
          },
        },
      }),
    );
    const store = await freshStore();
    const s = () => store.getState();
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    s().addMessage('old', user('u2b', 'a1'));
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2b']);
    s().switchBranch('old', 'a2');
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('renombrar y abrir un mensaje de otra rama', async () => {
    const store = await freshStore();
    const s = () => store.getState();
    const id = s().createConversation('m');
    s().addMessage(id, user('u1'));
    s().addMessage(id, reply('a1'));
    s().addMessage(id, reply('a1b', 'u1'));
    s().renameConversation(id, '  Nuevo nombre ');
    expect(s().conversations[0].title).toBe('Nuevo nombre');
    s().renameConversation(id, '   ');
    expect(s().conversations[0].title).toBe('Nuevo nombre');

    s().createConversation('m');
    s().openConversationAt(id, 'a1');
    expect(s().activeId).toBe(id);
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(s().focusMessage?.id).toBe('a1');
  });

  it('no se cambia de rama mientras ese chat genera', async () => {
    const store = await freshStore();
    const s = () => store.getState();
    const id = s().createConversation('m');
    s().addMessage(id, user('u1'));
    s().addMessage(id, reply('a1'));
    s().addMessage(id, reply('a1b', 'u1'));
    s().setStreamState({ conversationId: id, isStreaming: true });
    s().switchBranch(id, 'a1');
    expect(s().messages.map((m) => m.id)).toEqual(['u1', 'a1b']);
  });
});
