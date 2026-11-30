/**
 * Fork de Javi: sincronización de las conversaciones con el servidor.
 *
 * El store sigue guardando todo en localStorage, que hace de caché inmediata
 * y permite usar la app sin servidor. Encima:
 *
 * - Cada cambio local marca la conversación como «pendiente» (lista guardada
 *   en localStorage) y, poco después, se sube entera con PUT. Mientras una
 *   conversación está generando respuesta no se sube: se sube al terminar.
 * - Los borrados también quedan pendientes hasta que el servidor confirma.
 * - Al arrancar (`initConversationSync`): se suben las pendientes, se
 *   aplican los borrados pendientes y, después, MANDA EL SERVIDOR: lo que
 *   hay en el servidor sustituye a la caché, salvo las conversaciones con
 *   cambios locales sin subir.
 * - Migración única: la primera vez se suben todas las conversaciones que
 *   solo existen en localStorage. Después, una conversación local que no
 *   está en el servidor ni pendiente se considera borrada en el servidor.
 * - Sin red, todo falla en silencio: los cambios siguen pendientes y se
 *   suben en el siguiente intento.
 */
import type { Conversation } from '../types';
import {
  deleteServerConversation,
  fetchAllConversations,
  importConversations,
  putConversation,
} from './conversations-api';

const DIRTY_KEY = 'artemisa-conv-sync-dirty';
const DELETED_KEY = 'artemisa-conv-sync-deleted';
const MIGRATED_KEY = 'artemisa-conv-sync-migrated';

const FLUSH_DELAY_MS = 600;
const RETRY_DELAY_MS = 30_000;

/** Lo que el store expone a la sincronización (se inyecta para evitar ciclos). */
export interface SyncHost {
  /** Conversaciones de la caché local (localStorage). */
  readLocal: () => Record<string, Conversation>;
  /** Sustituye la caché local por `convs` (tras sincronizar con el servidor). */
  applyServerState: (convs: Record<string, Conversation>) => void;
  /** Conversación que está generando respuesta ahora mismo, si la hay. */
  streamingId: () => string | null;
}

let host: SyncHost | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
let serverReady = false;

export function registerSyncHost(h: SyncHost): void {
  host = h;
}

// ── Listas de pendientes en localStorage ─────────────────────────────

function readIds(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeIds(key: string, ids: Set<string>): void {
  try {
    if (ids.size === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    // Sin espacio: se reintentará con lo que haya en memoria del servidor.
  }
}

function isMigrated(): boolean {
  try {
    return localStorage.getItem(MIGRATED_KEY) === '1';
  } catch {
    return false;
  }
}

const canSync = () => typeof window !== 'undefined' && typeof fetch === 'function';

/** Marca una conversación con cambios locales sin subir. */
export function markDirty(id: string): void {
  const dirty = readIds(DIRTY_KEY);
  if (!dirty.has(id)) {
    dirty.add(id);
    writeIds(DIRTY_KEY, dirty);
  }
  const deleted = readIds(DELETED_KEY);
  if (deleted.delete(id)) writeIds(DELETED_KEY, deleted);
}

/** Marca una conversación como borrada (pendiente de borrar en el servidor). */
export function markDeleted(id: string): void {
  const deleted = readIds(DELETED_KEY);
  deleted.add(id);
  writeIds(DELETED_KEY, deleted);
  const dirty = readIds(DIRTY_KEY);
  if (dirty.delete(id)) writeIds(DIRTY_KEY, dirty);
}

/** Marca y sube pronto (con un pequeño retardo para agrupar cambios). */
export function scheduleSync(id: string): void {
  markDirty(id);
  flushSoon();
}

export function scheduleDelete(id: string): void {
  markDeleted(id);
  flushSoon();
}

export function flushSoon(delay = FLUSH_DELAY_MS): void {
  if (!canSync()) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushNow();
  }, delay);
}

/** Sube los cambios y borrados pendientes. Nunca lanza. */
export async function flushNow(): Promise<void> {
  if (!host || !canSync()) return;
  if (flushing) return flushing;
  const h = host;
  flushing = (async () => {
    const streaming = h.streamingId();
    for (const id of readIds(DELETED_KEY)) {
      try {
        await deleteServerConversation(id);
        const deleted = readIds(DELETED_KEY);
        deleted.delete(id);
        writeIds(DELETED_KEY, deleted);
      } catch {
        return; // sin servidor: se reintenta más tarde
      }
    }
    const local = h.readLocal();
    for (const id of readIds(DIRTY_KEY)) {
      if (id === streaming) continue; // se sube al terminar la respuesta
      const conv = local[id];
      try {
        if (conv) await putConversation(conv);
        const dirty = readIds(DIRTY_KEY);
        // Si cambió mientras subía, sigue pendiente (lo cubre el siguiente flush).
        if (!conv || JSON.stringify(h.readLocal()[id]) === JSON.stringify(conv)) {
          dirty.delete(id);
          writeIds(DIRTY_KEY, dirty);
        }
      } catch {
        return;
      }
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

// ── Arranque ─────────────────────────────────────────────────────────

export interface SyncPlanInput {
  local: Record<string, Conversation>;
  server: Conversation[];
  dirty: Set<string>;
  deleted: Set<string>;
  migrated: boolean;
  streamingId?: string | null;
}

export interface SyncPlan {
  /** Conversaciones locales que hay que subir (sobrescriben las del servidor). */
  upload: Conversation[];
  /** Ids que hay que borrar en el servidor. */
  remove: string[];
  /** Estado final de la caché local. */
  result: Record<string, Conversation>;
}

/**
 * Decide qué subir, qué borrar y con qué se queda la caché (función pura).
 *
 * Manda el servidor, salvo para las conversaciones con cambios locales sin
 * subir o la que está generando. Antes de migrar, todo lo que solo está en
 * local se sube.
 */
export function planSync({
  local,
  server,
  dirty,
  deleted,
  migrated,
  streamingId,
}: SyncPlanInput): SyncPlan {
  const result: Record<string, Conversation> = {};
  const upload: Conversation[] = [];
  const serverIds = new Set(server.map((c) => c.id));
  for (const conv of server) {
    if (deleted.has(conv.id)) continue;
    result[conv.id] = conv;
  }
  for (const conv of Object.values(local)) {
    if (deleted.has(conv.id)) continue;
    const keepLocal =
      dirty.has(conv.id) || conv.id === streamingId || (!migrated && !serverIds.has(conv.id));
    if (!keepLocal) continue;
    result[conv.id] = conv;
    if (conv.id !== streamingId) upload.push(conv);
  }
  const remove = [...deleted].filter((id) => serverIds.has(id));
  return { upload, remove, result };
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Sincroniza al arrancar. Devuelve true si se pudo hablar con el servidor.
 * Si no hay servidor, lo reintenta cada 30 s en segundo plano.
 */
export async function initConversationSync(): Promise<boolean> {
  if (!host || !canSync()) return false;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const h = host;
  try {
    const server = await fetchAllConversations();
    const migrated = isMigrated();
    const deletedBefore = readIds(DELETED_KEY);
    const plan = planSync({
      local: h.readLocal(),
      server,
      dirty: readIds(DIRTY_KEY),
      deleted: deletedBefore,
      migrated,
      streamingId: h.streamingId(),
    });
    for (const id of plan.remove) await deleteServerConversation(id);
    // Los borrados que ya no están en el servidor quedan hechos; los que
    // lleguen mientras tanto siguen pendientes.
    writeIds(DELETED_KEY, new Set([...readIds(DELETED_KEY)].filter((id) => !deletedBefore.has(id))));
    if (plan.upload.length > 0) {
      // Una sola petición; sobrescribe porque los cambios locales mandan.
      await importConversations(plan.upload, true);
    }
    const uploaded = new Set(plan.upload.map((c) => c.id));
    const dirtyNow = readIds(DIRTY_KEY);
    const stillDirty = new Set([...dirtyNow].filter((id) => !uploaded.has(id)));
    writeIds(DIRTY_KEY, stillDirty);
    try {
      localStorage.setItem(MIGRATED_KEY, '1');
    } catch {
      // ignorado
    }
    // Lo que haya cambiado en local mientras tanto se conserva.
    const final = planSync({
      local: h.readLocal(),
      server: Object.values(plan.result),
      dirty: stillDirty,
      deleted: readIds(DELETED_KEY),
      migrated: true,
      streamingId: h.streamingId(),
    });
    h.applyServerState(final.result);
    serverReady = true;
    if (stillDirty.size > 0) flushSoon();
    return true;
  } catch {
    retryTimer = setTimeout(() => void initConversationSync(), RETRY_DELAY_MS);
    return false;
  }
}

/** true cuando ya se ha sincronizado al menos una vez con el servidor. */
export function isServerSynced(): boolean {
  return serverReady;
}
