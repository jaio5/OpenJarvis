/**
 * Fork de Javi: índice de artefactos (con versiones) de la conversación activa.
 * Va aparte de artifact-store.ts para que los componentes que solo abren el
 * panel no arrastren el store principal.
 */
import { useAppStore } from './store';
import { collectArtifacts, type ArtifactIndex, type MessageLike } from './artifacts';

// Caché por identidad del array de mensajes: el chat y el panel comparten el
// mismo cálculo en cada render en lugar de trocear la conversación dos veces.
let indexCache: { messages: readonly MessageLike[]; index: ArtifactIndex } | null = null;

export function getArtifactIndex(messages: readonly MessageLike[]): ArtifactIndex {
  if (indexCache?.messages !== messages) indexCache = { messages, index: collectArtifacts(messages) };
  return indexCache.index;
}

/** Artefactos (con sus versiones) de la conversación abierta. */
export function useArtifactIndex(): ArtifactIndex {
  return getArtifactIndex(useAppStore((s) => s.messages));
}

