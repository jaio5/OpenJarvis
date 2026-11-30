import { describe, expect, it } from 'vitest';
import type { Conversation } from '../types';
import { buildSnippet, searchLocalMessages, splitHighlight } from './conversation-search';
import { HIGHLIGHT_END as E, HIGHLIGHT_START as S } from './conversations-api';

const convs: Conversation[] = [
  {
    id: 'c1',
    title: 'Cocina',
    createdAt: 0,
    updatedAt: 0,
    model: 'm',
    messages: [
      { id: 'u1', role: 'user', content: '¿Cómo se hace la TORTILLA de patatas?', timestamp: 10 },
      { id: 'a1', role: 'assistant', content: '<think>tortilla secreta</think>Con huevos.', timestamp: 20 },
    ],
  },
  {
    id: 'c2',
    title: 'Viajes',
    createdAt: 0,
    updatedAt: 0,
    model: 'm',
    messages: [{ id: 'u9', role: 'user', content: 'Una tortilla en Madrid', timestamp: 30 }],
  },
];

describe('búsqueda local en los mensajes', () => {
  it('ignora mayúsculas y tildes y marca la coincidencia', () => {
    const hits = searchLocalMessages(convs, 'como tortilla');
    expect(hits.map((h) => h.messageId)).toEqual(['u1']);
    expect(hits[0].snippet).toContain(`${S}Cómo${E}`);
    expect(hits[0].snippet).toContain(`${S}TORTILLA${E}`);
  });

  it('ordena por fecha y no busca en el razonamiento', () => {
    const hits = searchLocalMessages(convs, 'tortilla');
    expect(hits.map((h) => h.messageId)).toEqual(['u9', 'u1']);
    expect(hits[0]).toMatchObject({ conversationId: 'c2', conversationTitle: 'Viajes', role: 'user' });
  });

  it('consulta vacía o sin coincidencias', () => {
    expect(searchLocalMessages(convs, '   ')).toEqual([]);
    expect(searchLocalMessages(convs, 'paella')).toEqual([]);
  });

  it('recorta textos largos con puntos suspensivos', () => {
    const long = 'a'.repeat(200) + ' clave ' + 'b'.repeat(200);
    const snip = buildSnippet(long, ['clave'])!;
    expect(snip.startsWith('…')).toBe(true);
    expect(snip.endsWith('…')).toBe(true);
    expect(snip).toContain(`${S}clave${E}`);
  });

  it('trocea el fragmento para pintarlo', () => {
    expect(splitHighlight(`hola ${S}mundo${E} y ${S}más${E}`)).toEqual([
      { text: 'hola ', hit: false },
      { text: 'mundo', hit: true },
      { text: ' y ', hit: false },
      { text: 'más', hit: true },
    ]);
    expect(splitHighlight('sin marcas')).toEqual([{ text: 'sin marcas', hit: false }]);
  });
});
