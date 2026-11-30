import { describe, expect, it } from 'vitest';
import type { Conversation } from '../types';
import { planSync } from './conversation-sync';

const conv = (id: string, title = id): Conversation => ({
  id,
  title,
  createdAt: 0,
  updatedAt: 0,
  model: 'm',
  messages: [],
});

describe('sincronización al arrancar', () => {
  it('migración: sube lo que solo está en local y manda el servidor en lo demás', () => {
    const plan = planSync({
      local: { a: conv('a', 'local'), b: conv('b') },
      server: [conv('a', 'servidor'), conv('c')],
      dirty: new Set(),
      deleted: new Set(),
      migrated: false,
    });
    expect(plan.upload.map((c) => c.id)).toEqual(['b']);
    expect(plan.remove).toEqual([]);
    expect(Object.keys(plan.result).sort()).toEqual(['a', 'b', 'c']);
    expect(plan.result.a.title).toBe('servidor');
  });

  it('tras migrar, lo local que no está en el servidor se descarta', () => {
    const plan = planSync({
      local: { a: conv('a'), b: conv('b') },
      server: [conv('a')],
      dirty: new Set(),
      deleted: new Set(),
      migrated: true,
    });
    expect(plan.upload).toEqual([]);
    expect(Object.keys(plan.result)).toEqual(['a']);
  });

  it('los cambios locales pendientes ganan y se suben', () => {
    const plan = planSync({
      local: { a: conv('a', 'editado sin red'), n: conv('n', 'nuevo sin red') },
      server: [conv('a', 'viejo')],
      dirty: new Set(['a', 'n']),
      deleted: new Set(),
      migrated: true,
    });
    expect(plan.upload.map((c) => c.id).sort()).toEqual(['a', 'n']);
    expect(plan.result.a.title).toBe('editado sin red');
    expect(plan.result.n.title).toBe('nuevo sin red');
  });

  it('los borrados pendientes se aplican en el servidor', () => {
    const plan = planSync({
      local: {},
      server: [conv('a'), conv('b')],
      dirty: new Set(),
      deleted: new Set(['a', 'zz']),
      migrated: true,
    });
    expect(plan.remove).toEqual(['a']);
    expect(Object.keys(plan.result)).toEqual(['b']);
  });

  it('la conversación que está generando se queda como está y no se sube', () => {
    const plan = planSync({
      local: { s: conv('s', 'a medias') },
      server: [conv('s', 'antes')],
      dirty: new Set(),
      deleted: new Set(),
      migrated: true,
      streamingId: 's',
    });
    expect(plan.upload).toEqual([]);
    expect(plan.result.s.title).toBe('a medias');
  });
});
