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
 *   aplican los borrados pendientes y, después, MANDA EL SERVIDOR en las
 *   conversaciones que tiene: su versión sustituye a la de la caché, salvo
 *   las que tienen cambios locales sin subir.
 * - Nunca se borra nada local sin prueba positiva: una conversación local
 *   que falta en el servidor solo se descarta si el servidor tiene su
 *   lápida (`deletedIds`). Si no, se vuelve a subir. Así, una BD borrada,
 *   recreada o de otro `OPENJARVIS_HOME` no se lleva el historial local.
 * - El servidor manda un `dbId` que identifica su BD. Si cambia respecto al
 *   guardado, se trata como «no migrado»: no se hace caso de sus lápidas y
 *   se sube todo lo que solo esté en local.
 * - Sin red, todo falla en silencio: los cambios siguen pendientes y se
 *   suben en el siguiente intento. Un 4xx de UNA conversación no para el
 *   resto: esa sigue pendiente y se pasa a la siguiente.
 */
import type { Conversation } from '../types';
import {
  deleteServerConversation,
  fetchConversationSnapshot,
  importConversations,
  putConversation,
} from './conversations-api';

const DIRTY_KEY = 'artemisa-conv-sync-dirty';
const DELETED_KEY = 'artemisa-conv-sync-deleted';
const MIGRATED_KEY = 'artemisa-conv-sync-migrated';
const DB_ID_KEY = 'artemisa-conv-sync-db-id';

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

/** Resultado de la última sincronización al arrancar. */
export interface SyncReport {
  /** Conversaciones que el servidor importó de verdad. */
  uploaded: number;
  /** Ids que el servidor rechazó (siguen en local). */
  failed: string[];
}

let host: SyncHost | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
let serverReady = false;
let report: SyncReport | null = null;

/**
 * Fork de Javi: lo que `flushNow` sube o borra mientras está en vuelo el GET
 * de `initConversationSync`. La foto del servidor es anterior a esos cambios,
 * así que para esos ids manda la versión local.
 */
let initWindow: { uploaded: Set<string>; deleted: Set<string> } | null = null;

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

function readKey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignorado
  }
}

const canSync = () => typeof window !== 'undefined' && typeof fetch === 'function';

/**
 * Error de la propia conversación (4xx): reintentar no lo arregla de
 * inmediato, pero no debe parar la subida de las demás. Sin red, 5xx, 408 o
 * 429 sí paran: se reintenta todo más tarde.
 */
function isItemError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

const sameConv = (a: Conversation | undefined, b: Conversation | undefined) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Marca una conversación con cambios locales sin subir. */
export function markDirty(id: string): void {
  const deleted = readIds(DELETED_KEY);
  // Fork de Javi: un id con borrado pendiente que ya no existe en local (p. ej.
  // el final de un stream tras «Borrar todo») no se resucita.
  if (deleted.has(id) && !host?.readLocal()[id]) return;
  const dirty = readIds(DIRTY_KEY);
  if (!dirty.has(id)) {
    dirty.add(id);
    writeIds(DIRTY_KEY, dirty);
  }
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
        initWindow?.deleted.add(id);
      } catch (err) {
        if (isItemError(err)) continue; // sigue pendiente; las demás, adelante
        return; // sin servidor: se reintenta más tarde
      }
    }
    const local = h.readLocal();
    for (const id of readIds(DIRTY_KEY)) {
      if (id === streaming) continue; // se sube al terminar la respuesta
      const conv = local[id];
      try {
        if (conv) {
          await putConversation(conv);
          initWindow?.uploaded.add(id);
        }
        const dirty = readIds(DIRTY_KEY);
        // Si cambió mientras subía, sigue pendiente (lo cubre el siguiente flush).
        if (!conv || sameConv(h.readLocal()[id], conv)) {
          dirty.delete(id);
          writeIds(DIRTY_KEY, dirty);
        }
      } catch (err) {
        if (isItemError(err)) continue;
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
  /** Lápidas del servidor: ids borrados allí (prueba positiva de borrado). */
  serverDeleted?: Set<string>;
  /** Ids ya subidos después de la foto del servidor: manda la versión local. */
  keepLocal?: Set<string>;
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
 * Manda el servidor en lo que tiene, salvo para las conversaciones con
 * cambios locales sin subir, la que está generando o las ya subidas tras la
 * foto (`keepLocal`). Lo local que falta en el servidor se sube, salvo que
 * el servidor tenga su lápida y la BD sea la ya conocida (`migrated`).
 */
export function planSync({
  local,
  server,
  dirty,
  deleted,
  migrated,
  streamingId,
  serverDeleted,
  keepLocal,
}: SyncPlanInput): SyncPlan {
  const result: Record<string, Conversation> = {};
  const upload: Conversation[] = [];
  const serverIds = new Set(server.map((c) => c.id));
  for (const conv of server) {
    if (deleted.has(conv.id)) continue;
    result[conv.id] = conv;
  }
  for (const conv of Object.values(local)) {
    const id = conv.id;
    if (deleted.has(id)) continue;
    if (id === streamingId) {
      result[id] = conv; // se sube al terminar la respuesta
      continue;
    }
    if (dirty.has(id)) {
      result[id] = conv;
      upload.push(conv);
      continue;
    }
    if (keepLocal?.has(id)) {
      result[id] = conv; // ya está subida: la foto del servidor es anterior
      continue;
    }
    if (serverIds.has(id)) continue; // manda el servidor
    // Falta en el servidor: solo se descarta con lápida de una BD conocida.
    if (migrated && serverDeleted?.has(id)) continue;
    result[id] = conv;
    upload.push(conv);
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
  const win = { uploaded: new Set<string>(), deleted: new Set<string>() };
  initWindow = win;
  try {
    const snap = await fetchConversationSnapshot();
    // Fork de Javi: otra BD (borrada, recreada u otro OPENJARVIS_HOME) cuenta
    // como no migrada. Sin `dbId` guardado (versiones anteriores) se adopta.
    const storedDbId = readKey(DB_ID_KEY);
    const sameDb = snap.dbId === null || storedDbId === null || storedDbId === snap.dbId;
    const migrated = readKey(MIGRATED_KEY) === '1' && sameDb;
    const deletedBefore = readIds(DELETED_KEY);
    const tombstones = new Set(snap.deletedIds ?? []);
    const plan = planSync({
      local: h.readLocal(),
      server: snap.conversations,
      dirty: readIds(DIRTY_KEY),
      deleted: new Set([...deletedBefore, ...win.deleted]),
      migrated,
      streamingId: h.streamingId(),
      serverDeleted: tombstones,
      keepLocal: win.uploaded,
    });
    const removeFailed = new Set<string>();
    for (const id of plan.remove) {
      if (win.deleted.has(id)) continue; // ya lo borró flushNow
      try {
        await deleteServerConversation(id);
      } catch (err) {
        if (!isItemError(err)) throw err;
        removeFailed.add(id);
      }
    }
    // Los borrados que ya no están en el servidor quedan hechos; los que
    // lleguen mientras tanto (o los rechazados) siguen pendientes.
    writeIds(
      DELETED_KEY,
      new Set(
        [...readIds(DELETED_KEY)].filter((id) => !deletedBefore.has(id) || removeFailed.has(id)),
      ),
    );
    const imported = new Set<string>();
    const failed: string[] = [];
    if (plan.upload.length > 0) {
      // Una sola petición; sobrescribe porque los cambios locales mandan.
      const res = await importConversations(plan.upload, true);
      for (const id of res.imported) imported.add(id);
      for (const e of res.errors ?? []) if (e.id) failed.push(e.id);
    }
    // Solo dejan de estar pendientes las importadas de verdad (y sin cambios
    // locales desde que se subieron).
    const sent = new Map(plan.upload.map((c) => [c.id, c]));
    const localNow = h.readLocal();
    const stillDirty = new Set(
      [...readIds(DIRTY_KEY)].filter(
        (id) => !(imported.has(id) && sameConv(localNow[id], sent.get(id))),
      ),
    );
    writeIds(DIRTY_KEY, stillDirty);
    writeKey(MIGRATED_KEY, '1');
    if (snap.dbId) writeKey(DB_ID_KEY, snap.dbId);
    report = { uploaded: imported.size, failed };
    // Lo que haya cambiado en local mientras tanto se conserva.
    const final = planSync({
      local: h.readLocal(),
      server: Object.values(plan.result),
      dirty: stillDirty,
      deleted: new Set([...readIds(DELETED_KEY), ...win.deleted]),
      // Las lápidas solo cuentan si ya contaron en el primer paso.
      migrated,
      streamingId: h.streamingId(),
      serverDeleted: tombstones,
      keepLocal: win.uploaded,
    });
    h.applyServerState(final.result);
    serverReady = true;
    if (stillDirty.size > 0 || readIds(DELETED_KEY).size > 0) flushSoon();
    return true;
  } catch {
    retryTimer = setTimeout(() => void initConversationSync(), RETRY_DELAY_MS);
    return false;
  } finally {
    if (initWindow === win) initWindow = null;
  }
}

/** true cuando ya se ha sincronizado al menos una vez con el servidor. */
export function isServerSynced(): boolean {
  return serverReady;
}

/** Resumen de la última sincronización al arrancar (null si aún no hubo). */
export function lastSyncReport(): SyncReport | null {
  return report;
}
