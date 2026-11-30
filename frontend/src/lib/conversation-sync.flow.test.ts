/**
 * Fork de Javi: pruebas de la sincronización con la API simulada. Reproducen
 * los fallos 1-4 que encontró el QA (pérdida del historial con un servidor
 * vacío, carrera entre init y flush, import todo-o-nada y borrados que
 * reaparecen).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../types';

const api = vi.hoisted(() => ({
  fetchConversationSnapshot: vi.fn(),
  putConversation: vi.fn(),
  importConversations: vi.fn(),
  deleteServerConversation: vi.fn(),
}));
vi.mock('./conversations-api', () => api);

class MemoryStorage {
  store = new Map<string, string>();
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

const g = globalThis as unknown as { localStorage?: MemoryStorage; window?: unknown };

const conv = (id: string, title = id): Conversation => ({
  id,
  title,
  createdAt: 1,
  updatedAt: 1,
  model: 'm',
  messages: [],
});

const ids = (key: string): string[] => {
  const raw = g.localStorage!.getItem(key);
  return raw ? (JSON.parse(raw) as string[]).sort() : [];
};

function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

/** Un GET que no contesta hasta que el test lo suelta. */
function pendingSnapshot() {
  let release: (v: unknown) => void = () => {};
  api.fetchConversationSnapshot.mockImplementationOnce(
    () => new Promise((r) => (release = r)),
  );
  return (conversations: Conversation[], extra: Record<string, unknown> = {}) =>
    release({ conversations, dbId: 'db1', deletedIds: [], ...extra });
}

async function setup(local: Record<string, Conversation>) {
  const sync = await import('./conversation-sync');
  const state = { local: { ...local }, applied: null as Record<string, Conversation> | null };
  sync.registerSyncHost({
    readLocal: () => state.local,
    applyServerState: (c) => {
      state.applied = c;
      state.local = c;
    },
    streamingId: () => null,
  });
  return { sync, state };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  g.localStorage = new MemoryStorage();
  g.window = globalThis;
  for (const fn of Object.values(api)) fn.mockReset();
  api.putConversation.mockResolvedValue(undefined);
  api.deleteServerConversation.mockResolvedValue(undefined);
  api.importConversations.mockImplementation(async (convs: Conversation[]) => ({
    imported: convs.map((c) => c.id),
    skipped: [],
    errors: [],
  }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  g.localStorage = undefined;
  g.window = undefined;
});

describe('fallo 1: un servidor vacío no borra el historial local', () => {
  it('tras migrar, un GET con [] vuelve a subir todo y no borra nada', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'db1');
    const { sync, state } = await setup({ a: conv('a'), b: conv('b') });
    api.fetchConversationSnapshot.mockResolvedValueOnce({
      conversations: [],
      dbId: 'db1',
      deletedIds: [],
    });
    expect(await sync.initConversationSync()).toBe(true);
    expect(Object.keys(state.applied!).sort()).toEqual(['a', 'b']);
    const uploaded = api.importConversations.mock.calls[0][0] as Conversation[];
    expect(uploaded.map((c) => c.id).sort()).toEqual(['a', 'b']);
  });

  it('con lápida sí se borra en local', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'db1');
    const { sync, state } = await setup({ a: conv('a'), b: conv('b') });
    api.fetchConversationSnapshot.mockResolvedValueOnce({
      conversations: [conv('a')],
      dbId: 'db1',
      deletedIds: ['b'],
    });
    await sync.initConversationSync();
    expect(Object.keys(state.applied!)).toEqual(['a']);
    expect(api.importConversations).not.toHaveBeenCalled();
  });

  it('si cambia el db_id se trata como no migrado: nada se borra y se guarda el nuevo', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'viejo');
    const { sync, state } = await setup({ b: conv('b') });
    api.fetchConversationSnapshot.mockResolvedValueOnce({
      conversations: [],
      dbId: 'nuevo',
      deletedIds: ['b'],
    });
    await sync.initConversationSync();
    expect(Object.keys(state.applied!)).toEqual(['b']);
    expect(g.localStorage!.getItem('artemisa-conv-sync-db-id')).toBe('nuevo');
    expect(g.localStorage!.getItem('artemisa-conv-sync-migrated')).toBe('1');
  });

  it('un servidor antiguo sin dbId ni lápidas tampoco borra nada', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    const { sync, state } = await setup({ a: conv('a') });
    api.fetchConversationSnapshot.mockResolvedValueOnce({
      conversations: [],
      dbId: null,
      deletedIds: null,
    });
    await sync.initConversationSync();
    expect(Object.keys(state.applied!)).toEqual(['a']);
  });
});

describe('fallo 2: carrera entre initConversationSync y flushNow', () => {
  it('un chat creado y subido durante el GET no desaparece', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'db1');
    const { sync, state } = await setup({ a: conv('a') });
    const release = pendingSnapshot();
    const init = sync.initConversationSync();
    state.local = { ...state.local, b: conv('b') };
    sync.markDirty('b');
    await sync.flushNow();
    expect(api.putConversation).toHaveBeenCalledTimes(1);
    release([conv('a')]);
    await init;
    expect(Object.keys(state.applied!).sort()).toEqual(['a', 'b']);
  });

  it('una edición subida durante el GET no se pisa con la foto vieja', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'db1');
    const { sync, state } = await setup({ a: conv('a', 'viejo') });
    const release = pendingSnapshot();
    const init = sync.initConversationSync();
    state.local = { a: conv('a', 'editado') };
    sync.markDirty('a');
    await sync.flushNow();
    release([conv('a', 'viejo')]);
    await init;
    expect(state.applied!.a.title).toBe('editado');
  });

  it('un borrado subido durante el GET no resucita con la foto vieja', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-migrated', '1');
    g.localStorage!.setItem('artemisa-conv-sync-db-id', 'db1');
    const { sync, state } = await setup({ a: conv('a'), b: conv('b') });
    const release = pendingSnapshot();
    const init = sync.initConversationSync();
    state.local = { a: conv('a') };
    sync.markDeleted('b');
    await sync.flushNow();
    expect(api.deleteServerConversation).toHaveBeenCalledWith('b');
    release([conv('a'), conv('b')]);
    await init;
    expect(Object.keys(state.applied!)).toEqual(['a']);
  });
});

describe('fallo 3: subidas parciales', () => {
  it('init solo limpia como pendientes las que el servidor importó', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-dirty', JSON.stringify(['a', 'b']));
    const { sync, state } = await setup({ a: conv('a'), b: conv('b') });
    api.fetchConversationSnapshot.mockResolvedValueOnce({
      conversations: [],
      dbId: 'db1',
      deletedIds: [],
    });
    api.importConversations.mockResolvedValueOnce({
      imported: ['a'],
      skipped: [],
      errors: [{ index: 1, id: 'b', detail: 'role debe ser user o assistant' }],
    });
    const res = await sync.initConversationSync();
    expect(res).toBe(true);
    expect(sync.lastSyncReport()?.uploaded).toBe(1);
    expect(ids('artemisa-conv-sync-dirty')).toEqual(['b']);
    // La que falló sigue en local: no se pierde.
    expect(Object.keys(state.applied!).sort()).toEqual(['a', 'b']);
  });

  it('flushNow sigue tras un 4xx de una conversación y la deja pendiente', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-dirty', JSON.stringify(['x', 'y', 'z']));
    const { sync } = await setup({ x: conv('x'), y: conv('y'), z: conv('z') });
    api.putConversation.mockImplementation(async (c: Conversation) => {
      if (c.id === 'x') throw httpError(422);
    });
    await sync.flushNow();
    expect(api.putConversation).toHaveBeenCalledTimes(3);
    expect(ids('artemisa-conv-sync-dirty')).toEqual(['x']);
  });

  it('sin red (o 5xx) flushNow para y lo deja todo pendiente', async () => {
    g.localStorage!.setItem('artemisa-conv-sync-dirty', JSON.stringify(['x', 'y']));
    const { sync } = await setup({ x: conv('x'), y: conv('y') });
    api.putConversation.mockRejectedValue(new TypeError('Failed to fetch'));
    await sync.flushNow();
    expect(api.putConversation).toHaveBeenCalledTimes(1);
    expect(ids('artemisa-conv-sync-dirty')).toEqual(['x', 'y']);
  });
});

describe('fallo 4: borrados que reaparecen', () => {
  it('marcar como pendiente un id borrado que ya no está en local no cancela el borrado', async () => {
    const { sync } = await setup({});
    sync.markDeleted('a');
    sync.markDirty('a'); // p. ej. syncConversation al acabar un stream
    expect(ids('artemisa-conv-sync-deleted')).toEqual(['a']);
    expect(ids('artemisa-conv-sync-dirty')).toEqual([]);
  });

  it('si el id vuelve a existir en local (reimportado), sí gana el cambio', async () => {
    const { sync, state } = await setup({});
    sync.markDeleted('a');
    state.local = { a: conv('a') };
    sync.markDirty('a');
    expect(ids('artemisa-conv-sync-deleted')).toEqual([]);
    expect(ids('artemisa-conv-sync-dirty')).toEqual(['a']);
  });
});
