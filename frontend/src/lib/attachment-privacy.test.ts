import { describe, expect, it } from 'vitest';
import { hasAttachments } from './attachment-privacy';
import type { ChatMessage } from '../types';

const msg = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: Math.random().toString(36).slice(2),
  role: 'user',
  content: 'hola',
  timestamp: 0,
  ...extra,
});

describe('hasAttachments', () => {
  it('is false for a chat without attachments', () => {
    expect(hasAttachments([])).toBe(false);
    expect(hasAttachments([msg(), msg({ role: 'assistant' }), msg()])).toBe(false);
    expect(hasAttachments([msg({ attachments: [] })])).toBe(false);
  });

  it('remembers an image sent in an earlier turn (the QA case)', () => {
    // La imagen solo viaja con su mensaje: en el tercer turno ya no está,
    // pero los metadatos sí.
    const history = [
      msg({ attachments: [{ name: 'factura.png', kind: 'image', size: 1234 }] }),
      msg({ role: 'assistant', content: 'Es la factura de la luz' }),
      msg({ content: 'Refactoriza este módulo…' }),
    ];
    expect(hasAttachments(history)).toBe(true);
  });

  it('detects documents even when contextText was trimmed from the cache', () => {
    const doc = msg({ attachments: [{ name: 'contrato.pdf', kind: 'file', size: 99 }] });
    expect(doc.contextText).toBeUndefined();
    expect(hasAttachments([doc, msg()])).toBe(true);
  });

  it('also counts a document text without metadata', () => {
    expect(hasAttachments([msg({ contextText: '<documento nombre="a">x</documento>' })])).toBe(true);
    expect(hasAttachments([msg({ contextText: '   ' })])).toBe(false);
  });
});
