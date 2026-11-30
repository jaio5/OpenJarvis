/**
 * Fork de Javi: adjuntos del chat.
 *
 * - Las imágenes se reducen en el navegador (lado mayor 1568 px, como Claude)
 *   y viajan en el mensaje como partes `image_url` con data URL.
 * - El resto de archivos se convierten en texto en el servidor
 *   (`/v1/attachments/extract`) y entran en el mensaje como bloques
 *   `<documento nombre="…">`.
 *
 * En el historial se guardan el texto de los documentos (para que la
 * conversación lo siga teniendo en cuenta) y una miniatura de cada imagen;
 * la imagen completa solo va en la petición en la que se adjunta.
 */
import { apiFetch } from './api';
import type { AttachmentMeta } from '../types';

export interface PendingAttachment extends AttachmentMeta {
  id: string;
  status: 'loading' | 'ready' | 'error';
  error?: string;
  /** Imagen completa (data URL) para la petición. */
  dataUrl?: string;
  /** Texto extraído de un documento. */
  text?: string;
}

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_SIDE = 1568;
const THUMB_SIDE = 160;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export function isImageFile(file: File): boolean {
  return IMAGE_TYPES.includes(file.type);
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo abrir la imagen'));
    };
    img.src = url;
  });
}

function drawScaled(img: HTMLImageElement, maxSide: number, type: string, quality?: number): string {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas no disponible');
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL(type, quality);
}

export async function readImage(file: File): Promise<Pick<PendingAttachment, 'dataUrl' | 'thumb'>> {
  const img = await loadImage(file);
  // PNG conserva capturas de pantalla nítidas; el resto, JPEG (más ligero).
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  return {
    dataUrl: drawScaled(img, MAX_SIDE, type, 0.9),
    thumb: drawScaled(img, THUMB_SIDE, 'image/jpeg', 0.7),
  };
}

export async function extractFile(
  file: File,
): Promise<Pick<PendingAttachment, 'text' | 'chars' | 'truncated'>> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await apiFetch('/v1/attachments/extract', { method: 'POST', body: form });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return { text: data.text, chars: data.chars, truncated: data.truncated };
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Bloques `<documento>` de los archivos de texto, para el historial. */
export function documentContext(attachments: PendingAttachment[]): string {
  return attachments
    .filter((a) => a.kind === 'file' && a.status === 'ready' && a.text)
    .map((a) => {
      const note = a.truncated ? ' recortado="sí"' : '';
      return `<documento nombre="${escapeAttr(a.name)}"${note}>\n${a.text}\n</documento>`;
    })
    .join('\n\n');
}

export type ApiContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;

/** Contenido de un mensaje para la API: texto o partes con imágenes. */
export function buildApiContent(
  text: string,
  contextText: string | undefined,
  images: string[] = [],
): ApiContent {
  const full = contextText ? `${contextText}\n\n${text}` : text;
  if (images.length === 0) return full;
  return [
    ...(full ? [{ type: 'text' as const, text: full }] : []),
    ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
  ];
}

export function toMeta(a: PendingAttachment): AttachmentMeta {
  return {
    name: a.name,
    kind: a.kind,
    size: a.size,
    ...(a.thumb ? { thumb: a.thumb } : {}),
    ...(a.chars !== undefined ? { chars: a.chars } : {}),
    ...(a.truncated ? { truncated: true } : {}),
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
