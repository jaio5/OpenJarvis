/**
 * Fork de Javi: búsqueda en el contenido de los mensajes.
 *
 * Con servidor se usa su índice FTS5 (`searchServerMessages`); sin servidor,
 * esta búsqueda local en la caché, que devuelve el mismo formato: el texto
 * que coincide va entre HIGHLIGHT_START y HIGHLIGHT_END. Ignora mayúsculas y
 * tildes, y exige que aparezcan todas las palabras (como el FTS).
 */
import type { Conversation } from '../types';
import {
  HIGHLIGHT_END,
  HIGHLIGHT_START,
  searchServerMessages,
  type MessageSearchHit,
} from './conversations-api';
import { stripThinkTags } from './message-text';

const SNIPPET_RADIUS = 60;
const MAX_RESULTS = 50;

/** Minúsculas y sin tildes, conservando la longitud carácter a carácter. */
function fold(text: string): string {
  let out = '';
  for (const ch of text) {
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    // Si al plegar cambia la longitud (ligaduras raras), se deja tal cual para
    // que los índices sigan cuadrando con el texto original.
    out += base.length === ch.length ? base : ch;
  }
  return out;
}

function words(q: string): string[] {
  return fold(q).match(/[\p{L}\p{N}_]+/gu) ?? [];
}

/** Fragmento alrededor de la primera coincidencia, con todas marcadas. */
export function buildSnippet(text: string, terms: string[]): string | null {
  const folded = fold(text);
  const ranges: Array<[number, number]> = [];
  for (const t of terms) {
    let from = 0;
    let found = false;
    for (;;) {
      const i = folded.indexOf(t, from);
      if (i === -1) break;
      found = true;
      ranges.push([i, i + t.length]);
      from = i + t.length;
    }
    if (!found) return null;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const first = ranges[0][0];
  const start = Math.max(0, first - SNIPPET_RADIUS);
  const end = Math.min(text.length, first + SNIPPET_RADIUS * 2);
  let out = start > 0 ? '…' : '';
  let pos = start;
  for (const [a, b] of ranges) {
    if (b <= pos || a >= end) continue;
    const s = Math.max(a, pos);
    out += text.slice(pos, s) + HIGHLIGHT_START + text.slice(s, Math.min(b, end)) + HIGHLIGHT_END;
    pos = Math.min(b, end);
  }
  out += text.slice(pos, end) + (end < text.length ? '…' : '');
  return out.replace(/\s+/g, ' ');
}

/** Búsqueda local en todas las ramas de todas las conversaciones. */
export function searchLocalMessages(
  conversations: Conversation[],
  query: string,
  limit = MAX_RESULTS,
): MessageSearchHit[] {
  const terms = words(query);
  if (terms.length === 0) return [];
  const hits: MessageSearchHit[] = [];
  for (const conv of conversations) {
    for (const m of conv.messages) {
      const text = m.role === 'assistant' ? stripThinkTags(m.content) : m.content;
      const snippet = buildSnippet(text, terms);
      if (!snippet) continue;
      hits.push({
        conversationId: conv.id,
        conversationTitle: conv.title,
        messageId: m.id,
        role: m.role,
        timestamp: m.timestamp,
        snippet,
      });
    }
  }
  hits.sort((a, b) => b.timestamp - a.timestamp);
  return hits.slice(0, limit);
}

/** Busca en el servidor y, si no responde, en la caché local. */
export async function searchMessages(
  conversations: Conversation[],
  query: string,
): Promise<{ hits: MessageSearchHit[]; source: 'server' | 'local' }> {
  try {
    const hits = await searchServerMessages(query);
    // Se descarta lo que ya no existe en la caché (p. ej. un borrado pendiente).
    const known = new Set(conversations.map((c) => c.id));
    return { hits: hits.filter((h) => known.has(h.conversationId)), source: 'server' };
  } catch {
    return { hits: searchLocalMessages(conversations, query), source: 'local' };
  }
}

/** Trocea un fragmento en partes normales y resaltadas para pintarlo. */
export function splitHighlight(snippet: string): Array<{ text: string; hit: boolean }> {
  const parts: Array<{ text: string; hit: boolean }> = [];
  let rest = snippet;
  for (;;) {
    const a = rest.indexOf(HIGHLIGHT_START);
    if (a === -1) break;
    const b = rest.indexOf(HIGHLIGHT_END, a + 1);
    if (b === -1) break;
    if (a > 0) parts.push({ text: rest.slice(0, a), hit: false });
    parts.push({ text: rest.slice(a + 1, b), hit: true });
    rest = rest.slice(b + 1);
  }
  if (rest) parts.push({ text: rest, hit: false });
  return parts;
}
