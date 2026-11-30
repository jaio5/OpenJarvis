import type { ChatMessage } from '../types';

/**
 * Fork de Javi: ¿algún mensaje del historial que se envía tuvo adjuntos?
 *
 * Se mira en los metadatos `attachments` (que no se recortan de la caché
 * local) y, por si acaso, en `contextText`. Las imágenes solo viajan con su
 * propio mensaje y el texto de los documentos puede haberse recortado, así
 * que sin este indicador el servidor no sabría que la conversación tuvo
 * adjuntos y «auto» podría mandar un turno posterior a la nube.
 */
export function hasAttachments(
  history: ReadonlyArray<Pick<ChatMessage, 'attachments' | 'contextText'>>,
): boolean {
  return history.some(
    (m) => (m.attachments?.length ?? 0) > 0 || Boolean(m.contextText?.trim()),
  );
}
