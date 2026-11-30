/**
 * Fork de Javi: ramas de una conversación (editar y regenerar, como en Claude).
 *
 * Modelo de datos: `conversation.messages` guarda TODOS los mensajes de todas
 * las ramas, en orden de creación. Cada mensaje apunta a su padre con
 * `parentId` (`null` = primer mensaje). La conversación recuerda en
 * `activeLeafId` el último mensaje de la rama que se ve; los mensajes
 * visibles son el camino desde la raíz hasta esa hoja.
 *
 * Compatibilidad: los datos antiguos son una lista lineal sin `parentId`. Un
 * mensaje sin `parentId` (undefined) cuelga del mensaje anterior de la lista,
 * así que una lista lineal es una sola rama y no hace falta migrarla.
 */
import type { ChatMessage, Conversation } from '../types';

/** Padre efectivo de cada mensaje (resuelve los `parentId` implícitos). */
export function parentMap(messages: ChatMessage[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  messages.forEach((m, i) => {
    const parent =
      m.parentId !== undefined ? m.parentId : i > 0 ? messages[i - 1].id : null;
    map.set(m.id, parent);
  });
  return map;
}

/** Hijos de `parentId` (null = raíz) en orden de creación. */
export function childrenOf(
  messages: ChatMessage[],
  parentId: string | null,
  parents: Map<string, string | null> = parentMap(messages),
): ChatMessage[] {
  return messages.filter((m) => parents.get(m.id) === parentId);
}

/** Hoja por defecto: la indicada si existe; si no, el último mensaje. */
export function resolveLeafId(
  messages: ChatMessage[],
  leafId?: string | null,
): string | null {
  if (leafId && messages.some((m) => m.id === leafId)) return leafId;
  return messages.length > 0 ? messages[messages.length - 1].id : null;
}

/** Camino visible: de la raíz a la hoja activa. */
export function activePath(messages: ChatMessage[], leafId?: string | null): ChatMessage[] {
  const leaf = resolveLeafId(messages, leafId);
  if (!leaf) return [];
  const byId = new Map(messages.map((m) => [m.id, m]));
  const parents = parentMap(messages);
  const path: ChatMessage[] = [];
  const seen = new Set<string>();
  let cur: string | null | undefined = leaf;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const msg = byId.get(cur);
    if (!msg) break;
    path.push(msg);
    cur = parents.get(cur);
  }
  return path.reverse();
}

/** Mensajes visibles de una conversación. */
export function visibleMessages(conv: Pick<Conversation, 'messages' | 'activeLeafId'>): ChatMessage[] {
  return activePath(conv.messages, conv.activeLeafId);
}

/**
 * Baja desde `messageId` siguiendo siempre el hijo más reciente hasta una
 * hoja. Es la rama que se enseña al elegir otra versión de un turno.
 */
export function deepestLeaf(messages: ChatMessage[], messageId: string): string {
  const parents = parentMap(messages);
  let cur = messageId;
  const seen = new Set<string>([cur]);
  for (;;) {
    const kids = childrenOf(messages, cur, parents);
    if (kids.length === 0) return cur;
    const next = kids[kids.length - 1].id;
    if (seen.has(next)) return cur;
    seen.add(next);
    cur = next;
  }
}

export interface SiblingInfo {
  /** Posición (0..total-1) del mensaje entre sus hermanos. */
  index: number;
  total: number;
  siblings: ChatMessage[];
}

/** Versiones de un turno: los mensajes que comparten padre con `messageId`. */
export function siblingInfo(messages: ChatMessage[], messageId: string): SiblingInfo {
  const parents = parentMap(messages);
  if (!parents.has(messageId)) return { index: 0, total: 1, siblings: [] };
  const siblings = childrenOf(messages, parents.get(messageId) ?? null, parents);
  return {
    index: Math.max(0, siblings.findIndex((m) => m.id === messageId)),
    total: siblings.length,
    siblings,
  };
}

/** Hoja que hay que activar para ver la versión `index` del turno de `messageId`. */
export function leafForSibling(
  messages: ChatMessage[],
  messageId: string,
  index: number,
): string | null {
  const { siblings } = siblingInfo(messages, messageId);
  const target = siblings[index];
  return target ? deepestLeaf(messages, target.id) : null;
}

/** Padre efectivo de un mensaje (null si es raíz o no existe). */
export function parentOf(messages: ChatMessage[], messageId: string): string | null {
  return parentMap(messages).get(messageId) ?? null;
}

/**
 * Hace explícitos los `parentId` implícitos. Se usa antes de añadir un
 * mensaje en otra rama: a partir de entonces el orden de la lista ya no
 * basta para saber quién cuelga de quién.
 */
export function withExplicitParents(messages: ChatMessage[]): ChatMessage[] {
  const parents = parentMap(messages);
  return messages.map((m) =>
    m.parentId !== undefined ? m : { ...m, parentId: parents.get(m.id) ?? null },
  );
}
