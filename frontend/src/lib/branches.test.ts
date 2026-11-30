import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../types';
import {
  activePath,
  childrenOf,
  deepestLeaf,
  leafForSibling,
  parentMap,
  parentOf,
  resolveLeafId,
  siblingInfo,
  withExplicitParents,
} from './branches';

const msg = (id: string, role: 'user' | 'assistant', parentId?: string | null): ChatMessage => ({
  id,
  role,
  content: id,
  timestamp: 0,
  ...(parentId !== undefined ? { parentId } : {}),
});

// Datos antiguos: lista lineal sin parentId.
const linear = [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user'), msg('a2', 'assistant')];

// Árbol: u1 → a1 | a1b (regenerada); a1 → u2 | u2b (editada) → a2b.
const tree = [
  msg('u1', 'user', null),
  msg('a1', 'assistant', 'u1'),
  msg('u2', 'user', 'a1'),
  msg('a2', 'assistant', 'u2'),
  msg('a1b', 'assistant', 'u1'),
  msg('u2b', 'user', 'a1'),
  msg('a2b', 'assistant', 'u2b'),
];

describe('ramas: compatibilidad con listas lineales', () => {
  it('una lista sin parentId es una sola rama', () => {
    expect(activePath(linear).map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(parentMap(linear).get('u2')).toBe('a1');
    expect(parentMap(linear).get('u1')).toBeNull();
    expect(siblingInfo(linear, 'a2')).toMatchObject({ index: 0, total: 1 });
  });

  it('la hoja por defecto es el último mensaje', () => {
    expect(resolveLeafId(linear)).toBe('a2');
    expect(resolveLeafId(linear, 'no-existe')).toBe('a2');
    expect(resolveLeafId([], undefined)).toBeNull();
    expect(activePath([], undefined)).toEqual([]);
  });

  it('withExplicitParents fija los padres implícitos sin cambiar la rama', () => {
    const explicit = withExplicitParents(linear);
    expect(explicit.map((m) => m.parentId)).toEqual([null, 'u1', 'a1', 'u2']);
    expect(activePath(explicit).map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('se puede ramificar a partir de datos antiguos', () => {
    const branched = [...withExplicitParents(linear), msg('a1x', 'assistant', 'u1')];
    expect(activePath(branched, 'a1x').map((m) => m.id)).toEqual(['u1', 'a1x']);
    expect(activePath(branched, 'a2').map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });
});

describe('ramas: árbol', () => {
  it('el camino visible sigue la hoja activa', () => {
    expect(activePath(tree, 'a2').map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(activePath(tree, 'a2b').map((m) => m.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(activePath(tree, 'a1b').map((m) => m.id)).toEqual(['u1', 'a1b']);
  });

  it('cuenta las versiones de cada turno', () => {
    expect(siblingInfo(tree, 'a1')).toMatchObject({ index: 0, total: 2 });
    expect(siblingInfo(tree, 'a1b')).toMatchObject({ index: 1, total: 2 });
    expect(siblingInfo(tree, 'u2b')).toMatchObject({ index: 1, total: 2 });
    expect(siblingInfo(tree, 'u1')).toMatchObject({ index: 0, total: 1 });
    expect(childrenOf(tree, 'a1').map((m) => m.id)).toEqual(['u2', 'u2b']);
  });

  it('al cambiar de versión se baja por la rama más reciente', () => {
    expect(deepestLeaf(tree, 'a1')).toBe('a2b');
    expect(deepestLeaf(tree, 'u2')).toBe('a2');
    expect(leafForSibling(tree, 'a1b', 0)).toBe('a2b');
    expect(leafForSibling(tree, 'a1', 1)).toBe('a1b');
    expect(leafForSibling(tree, 'u2b', 0)).toBe('a2');
    expect(leafForSibling(tree, 'u2', 5)).toBeNull();
  });

  it('parentOf y ciclos rotos no cuelgan', () => {
    expect(parentOf(tree, 'u2b')).toBe('a1');
    expect(parentOf(tree, 'u1')).toBeNull();
    const cyclic = [msg('x', 'user', 'y'), msg('y', 'assistant', 'x')];
    expect(activePath(cyclic, 'y').map((m) => m.id)).toEqual(['x', 'y']);
    expect(deepestLeaf(cyclic, 'x')).toBe('y');
  });
});
