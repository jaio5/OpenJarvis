import { describe, expect, it } from 'vitest';
import { splitThink } from './message-text';
import { buildApiContent, documentContext, type PendingAttachment } from './attachments';

describe('splitThink', () => {
  it('separates a closed reasoning block', () => {
    expect(splitThink('<think>a ver</think>\n\nHola')).toEqual({
      reasoning: 'a ver',
      answer: 'Hola',
      thinking: false,
    });
  });

  it('marks an open block as still thinking', () => {
    expect(splitThink('<think>dándole vueltas')).toEqual({
      reasoning: 'dándole vueltas',
      answer: '',
      thinking: true,
    });
  });

  it('handles templates that only emit the closing tag', () => {
    expect(splitThink('pienso</think>Respuesta').answer).toBe('Respuesta');
    expect(splitThink('pienso</think>Respuesta').reasoning).toBe('pienso');
  });

  it('leaves plain answers alone', () => {
    expect(splitThink('Solo texto')).toEqual({ reasoning: '', answer: 'Solo texto', thinking: false });
  });
});

describe('attachments', () => {
  const doc: PendingAttachment = {
    id: '1',
    name: 'informe "final".md',
    kind: 'file',
    size: 10,
    status: 'ready',
    text: 'contenido',
    truncated: true,
  };

  it('wraps documents in <documento> blocks', () => {
    expect(documentContext([doc])).toBe(
      '<documento nombre="informe &quot;final&quot;.md" recortado="sí">\ncontenido\n</documento>',
    );
  });

  it('builds plain text without images and parts with images', () => {
    expect(buildApiContent('hola', 'ctx')).toBe('ctx\n\nhola');
    expect(buildApiContent('mira', undefined, ['data:image/png;base64,AAA'])).toEqual([
      { type: 'text', text: 'mira' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ]);
  });
});
