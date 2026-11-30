/**
 * Fork de Javi: qué artefacto está abierto en el panel lateral.
 * Estado de interfaz solamente; no se guarda con las conversaciones.
 */
import { create } from 'zustand';

export type ArtifactTab = 'preview' | 'code';

interface ArtifactPanelState {
  /** `id` del artefacto abierto, o null si el panel está cerrado. */
  openId: string | null;
  /** Versión fijada; null sigue siempre a la más reciente (útil durante el streaming). */
  version: number | null;
  tab: ArtifactTab;
  open: (id: string, version?: number | null) => void;
  setVersion: (version: number | null) => void;
  setTab: (tab: ArtifactTab) => void;
  close: () => void;
}

export const useArtifactStore = create<ArtifactPanelState>((set) => ({
  openId: null,
  version: null,
  tab: 'preview',
  open: (id, version = null) => set({ openId: id, version, tab: 'preview' }),
  setVersion: (version) => set({ version }),
  setTab: (tab) => set({ tab }),
  close: () => set({ openId: null, version: null }),
}));

// ── Ancho del panel ───────────────────────────────────────────────────

const WIDTH_KEY = 'artemisa-artifact-panel-width';
export const PANEL_MIN_WIDTH = 320;
export const PANEL_DEFAULT_WIDTH = 560;

export function clampPanelWidth(width: number, viewport = typeof window !== 'undefined' ? window.innerWidth : 1600): number {
  // El chat conserva siempre al menos ~360 px.
  const max = Math.max(PANEL_MIN_WIDTH, Math.min(viewport * 0.75, viewport - 360));
  return Math.round(Math.min(max, Math.max(PANEL_MIN_WIDTH, width)));
}

export function loadPanelWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    return clampPanelWidth(Number.isFinite(raw) && raw > 0 ? raw : PANEL_DEFAULT_WIDTH);
  } catch {
    return clampPanelWidth(PANEL_DEFAULT_WIDTH);
  }
}

export function savePanelWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Sin almacenamiento: el ancho no se recuerda, sin más.
  }
}
