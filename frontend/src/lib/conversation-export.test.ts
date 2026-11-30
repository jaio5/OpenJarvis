import { describe, expect, it } from 'vitest';
import type { Conversation } from '../types';
import { conversationToMarkdown, exportFileName } from './conversation-export';

const conv: Conversation = {
  id: 'c1',
  title: 'Receta de la tortilla',
  createdAt: new Date(2026, 10, 30, 9, 5).getTime(),
  updatedAt: new Date(2026, 10, 30, 9, 7).getTime(),
  model: 'qwen3:8b',
  activeLeafId: 'a1b',
  messages: [
    {
      id: 'u1',
      role: 'user',
      content: '¿Cómo la hago?',
      timestamp: 1,
      parentId: null,
      attachments: [
        { name: 'foto.png', kind: 'image', size: 2048 },
        { name: 'receta.pdf', kind: 'file', size: 3 * 1024 * 1024, truncated: true },
      ],
      contextText: 'texto interno del PDF',
    },
    { id: 'a1', role: 'assistant', content: 'Versión vieja', timestamp: 2, parentId: 'u1' },
    {
      id: 'a1b',
      role: 'assistant',
      content: '<think>Primero las patatas.</think>Pela y fríe las patatas.',
      timestamp: 3,
      parentId: 'u1',
      toolCalls: [{ id: 't', tool: 'web_search', arguments: '{}', status: 'success' }],
    },
  ],
};

describe('exportar a Markdown', () => {
  const md = conversationToMarkdown(conv);

  it('incluye cabecera y la rama visible', () => {
    expect(md.startsWith('# Receta de la tortilla\n')).toBe(true);
    expect(md).toContain('- Modelo: qwen3:8b');
    expect(md).toContain('- Creado: 2026-11-30 09:05');
    expect(md).toContain('### Tú\n\n**Adjuntos:**');
    expect(md).toContain('Pela y fríe las patatas.');
    expect(md).not.toContain('Versión vieja');
  });

  it('lista los adjuntos sin volcar el texto de los documentos', () => {
    expect(md).toContain('- foto.png (imagen, 2 KB)');
    expect(md).toContain('- receta.pdf (archivo, 3.0 MB, recortado)');
    expect(md).not.toContain('texto interno del PDF');
  });

  it('pliega el razonamiento en <details>', () => {
    expect(md).toContain(
      '<details>\n<summary>Razonamiento</summary>\n\nPrimero las patatas.\n\n</details>',
    );
    expect(md).not.toContain('<think>');
    expect(md).toContain('- web_search (ok)');
  });

  it('nombre de archivo seguro', () => {
    expect(exportFileName(conv)).toBe('receta-de-la-tortilla.md');
    expect(exportFileName({ title: '¿¿??' })).toBe('chat.md');
    expect(exportFileName({ title: 'Año: 2026 / plan' })).toBe('ano-2026-plan.md');
  });
});
