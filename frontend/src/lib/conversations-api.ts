/**
 * Fork de Javi: cliente de la API de conversaciones (`/v1/conversations`).
 *
 * El servidor guarda las conversaciones en el mismo formato que el frontend
 * (`Conversation` con todos sus mensajes, de todas las ramas).
 */
import { apiFetch } from './api';
import type { Conversation } from '../types';

/** Marcas que el servidor pone alrededor del texto que coincide. */
export const HIGHLIGHT_START = '\u0002';
export const HIGHLIGHT_END = '\u0003';

export interface MessageSearchHit {
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  role: 'user' | 'assistant';
  timestamp: number;
  /** Fragmento con el texto que coincide entre HIGHLIGHT_START y HIGHLIGHT_END. */
  snippet: string;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error((body as { detail?: string }).detail || `HTTP ${res.status}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * Fork de Javi: foto completa del servidor para sincronizar.
 *
 * - `dbId`: identidad de la base de datos del servidor (cambia si se borra o
 *   se recrea). `null` si el servidor es antiguo y no lo manda.
 * - `deletedIds`: lápidas, prueba positiva de que esas conversaciones se
 *   borraron en el servidor. `null` si el servidor no las conoce.
 */
export interface ConversationSnapshot {
  conversations: Conversation[];
  dbId: string | null;
  deletedIds: string[] | null;
}

export async function fetchConversationSnapshot(): Promise<ConversationSnapshot> {
  const data = await json<{
    conversations: Conversation[];
    dbId?: string;
    deletedIds?: string[];
  }>(await apiFetch('/v1/conversations?include_messages=true&include_deleted_ids=true'));
  return {
    conversations: data.conversations,
    dbId: typeof data.dbId === 'string' && data.dbId ? data.dbId : null,
    deletedIds: Array.isArray(data.deletedIds) ? data.deletedIds : null,
  };
}

export async function putConversation(conv: Conversation): Promise<void> {
  await json(
    await apiFetch(`/v1/conversations/${encodeURIComponent(conv.id)}`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(conv),
    }),
  );
}

/** Fork de Javi: una conversación del lote que el servidor no aceptó. */
export interface ImportError {
  index: number;
  id: string | null;
  detail: string;
}

export interface ImportResult {
  imported: string[];
  skipped: string[];
  /** Ausente en servidores antiguos (que fallaban el lote entero). */
  errors?: ImportError[];
}

/**
 * Sube varias de golpe. Con `overwrite`, sustituye las que ya existan.
 * Fork de Javi: el servidor importa una a una y devuelve en `errors` las que
 * no pudo; el resto quedan importadas.
 */
export async function importConversations(
  conversations: Conversation[],
  overwrite = false,
): Promise<ImportResult> {
  return json(
    await apiFetch('/v1/conversations/import', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ conversations, overwrite }),
    }),
  );
}

/** Borra en el servidor. Que ya no exista (404) también cuenta como hecho. */
export async function deleteServerConversation(id: string): Promise<void> {
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (res.status === 404) return;
  await json(res);
}

export async function searchServerMessages(q: string): Promise<MessageSearchHit[]> {
  const data = await json<{ results: MessageSearchHit[] }>(
    await apiFetch(`/v1/conversations/search?q=${encodeURIComponent(q)}`),
  );
  return data.results;
}
