import { useCallback, useEffect, useState } from 'react';
import { Cloud, RefreshCw } from 'lucide-react';
import { apiFetch, fetchModels } from '../lib/api';
import { useAppStore } from '../lib/store';

/**
 * Fork de Javi: estado de OpenCode Zen y Go (`/v1/opencode/*`).
 * Las claves se guardan con el ApiKeyInput de Ajustes (almacén seguro de
 * Windows); si no hay ninguna, el servidor usa la sesión de OpenCode del PC.
 */
interface ProviderStatus {
  engine: 'opencode' | 'opencode_go';
  key_source: '' | 'env' | 'archivo' | 'opencode' | 'manual';
  ok: boolean;
  error: string;
  models: string[];
}

const NAMES: Record<string, string> = {
  opencode: 'OpenCode Zen',
  opencode_go: 'OpenCode Go',
};
const SOURCES: Record<string, string> = {
  env: 'clave guardada en Artemisa',
  manual: 'clave guardada en Artemisa',
  archivo: 'clave en cloud-keys.env',
  opencode: 'sesión de OpenCode del PC',
};

export function OpenCodeStatus() {
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [usage, setUsage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setModels = useAppStore((s) => s.setModels);

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    setError(null);
    try {
      if (refresh) {
        const r = await apiFetch('/v1/opencode/refresh', { method: 'POST' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        setModels(await fetchModels());
      }
      const res = await apiFetch('/v1/opencode/status');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      setProviders(body.providers ?? []);
      const go = (body.providers ?? []).find((p: ProviderStatus) => p.engine === 'opencode_go');
      if (go?.ok) {
        const u = await apiFetch('/v1/opencode/usage');
        setUsage(u.ok ? summarizeUsage(await u.json()) : null);
      } else {
        setUsage(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [setModels]);

  useEffect(() => {
    void load();
    // Al guardar o borrar una clave en Ajustes, volver a comprobar.
    const onChange = () => void load(true);
    window.addEventListener('openjarvis-cloud-key-status-changed', onChange);
    return () => window.removeEventListener('openjarvis-cloud-key-status-changed', onChange);
  }, [load]);

  return (
    <div className="flex flex-col gap-2 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
      {(providers ?? []).map((p) => (
        <div key={p.engine} className="flex items-start gap-2">
          <Cloud
            size={14}
            className="mt-0.5 shrink-0"
            style={{ color: p.ok ? 'var(--color-success)' : 'var(--color-text-tertiary)' }}
          />
          <div className="min-w-0">
            <div style={{ color: 'var(--color-text)' }}>
              {NAMES[p.engine] ?? p.engine}:{' '}
              {p.ok ? `${p.models.length} modelos` : p.error || 'sin clave'}
            </div>
            {p.key_source && (
              <div style={{ color: 'var(--color-text-tertiary)' }}>
                Usa la {SOURCES[p.key_source] ?? p.key_source}
              </div>
            )}
            {p.engine === 'opencode_go' && usage && (
              <div style={{ color: 'var(--color-text-tertiary)' }}>{usage}</div>
            )}
          </div>
        </div>
      ))}
      {error && <div style={{ color: 'var(--color-error)' }}>No se pudo comprobar OpenCode: {error}</div>}
      <div className="flex items-center gap-3">
        <button
          onClick={() => void load(true)}
          disabled={busy}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer"
          style={{ border: '1px solid var(--color-border)', color: 'var(--color-text)', opacity: busy ? 0.6 : 1 }}
        >
          <RefreshCw size={12} className={busy ? 'animate-spin' : ''} /> Comprobar
        </button>
        <span style={{ color: 'var(--color-text-tertiary)' }}>
          Con estos modelos la conversación se envía a OpenCode.
        </span>
      </div>
    </div>
  );
}

/** Convierte la respuesta de /usage (formato no documentado) en una línea. */
function summarizeUsage(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const num = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : undefined);
  const used = num('used') ?? num('usage') ?? num('spent');
  const limit = num('limit') ?? num('quota');
  if (used !== undefined && limit) {
    return `Uso de Go: ${Math.round((used / limit) * 100)} % del límite`;
  }
  if (typeof d.percent === 'number') return `Uso de Go: ${Math.round(d.percent as number)} %`;
  return null;
}
