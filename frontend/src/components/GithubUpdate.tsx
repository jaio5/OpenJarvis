import { useCallback, useEffect, useState } from 'react';
import { GitBranch, RefreshCw, Download } from 'lucide-react';
import { apiFetch } from '../lib/api';

/**
 * Fork de Javi: comprobar y aplicar actualizaciones desde github.com/jaio5/OpenJarvis.
 * El backend (`/api/javi/update`) compara con origin/main y, al actualizar,
 * abre una ventana de PowerShell que recompila e instala la app.
 */
interface UpdateStatus {
  available: boolean;
  reason?: string;
  current?: string;
  latest?: string;
  behind?: number;
  ahead?: number;
  dirty?: boolean;
  changes?: string[];
}

export function GithubUpdate({ compact = false }: { compact?: boolean }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await apiFetch('/api/javi/update');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStatus(await res.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const update = async () => {
    setError(null);
    try {
      const res = await apiFetch('/api/javi/update', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `HTTP ${res.status}`);
      }
      setStarted(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const behind = status?.behind ?? 0;

  if (compact) {
    if (!status?.available || behind === 0 || started) return null;
    return (
      <button
        onClick={update}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer"
        style={{ color: 'var(--color-accent)', border: '1px solid var(--color-accent)' }}
        title="Actualizar desde GitHub"
      >
        <Download size={14} />
        ACTUALIZAR ({behind})
      </button>
    );
  }

  return (
    <div className="text-sm" style={{ color: 'var(--color-text-secondary)' }}>
      <div className="flex items-center gap-2 mb-2">
        <GitBranch size={16} />
        <span>github.com/jaio5/OpenJarvis · rama main</span>
      </div>
      {status?.available ? (
        <p className="mb-3 font-mono text-xs">
          Instalada: {status.current} · En GitHub: {status.latest}
          {behind > 0
            ? ` · ${behind} cambio${behind === 1 ? '' : 's'} nuevo${behind === 1 ? '' : 's'}`
            : ' · Al día'}
          {status.ahead ? ` · ${status.ahead} cambio(s) locales sin subir` : ''}
        </p>
      ) : status ? (
        <p className="mb-3 text-xs" style={{ color: 'var(--color-warning)' }}>
          No se puede comprobar: {status.reason}
        </p>
      ) : null}
      {behind > 0 && status?.changes && (
        <ul className="mb-3 text-xs font-mono" style={{ color: 'var(--color-text-tertiary)' }}>
          {status.changes.map((c) => (
            <li key={c}>› {c}</li>
          ))}
        </ul>
      )}
      {status?.dirty && (
        <p className="mb-3 text-xs" style={{ color: 'var(--color-warning)' }}>
          Tienes cambios sin guardar en el código; súbelos o guárdalos antes de actualizar.
        </p>
      )}
      <div className="flex gap-2">
        <button
          onClick={check}
          disabled={checking}
          className="flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer"
          style={{ border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
        >
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
          {checking ? 'Comprobando…' : 'Buscar actualizaciones'}
        </button>
        <button
          onClick={update}
          disabled={started}
          className="flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer"
          style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}
        >
          <Download size={14} />
          {started ? 'Actualizando…' : 'Actualizar desde GitHub'}
        </button>
      </div>
      {started && (
        <p className="mt-3 text-xs">
          Se ha abierto una ventana de PowerShell: cerrará la app, descargará los cambios,
          recompilará e instalará la nueva versión, y la volverá a abrir. Tarda unos minutos.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--color-error)' }}>
          {error}
        </p>
      )}
    </div>
  );
}
