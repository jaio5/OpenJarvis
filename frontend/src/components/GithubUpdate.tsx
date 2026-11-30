import { useCallback, useEffect, useRef, useState } from 'react';
import { GitBranch, RefreshCw, Download } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '../lib/api';
import { useAppStore } from '../lib/store';

/** Fork de Javi: actualización automática (activada salvo que se desactive). */
const AUTO_KEY = 'artemisa-auto-update';
const SNOOZE_KEY = 'artemisa-update-snooze';
const CHECK_EVERY_MS = 30 * 60 * 1000;
const COUNTDOWN_MS = 60 * 1000;

export function isAutoUpdateOn(): boolean {
  return localStorage.getItem(AUTO_KEY) !== '0';
}
export function setAutoUpdateOn(on: boolean): void {
  localStorage.setItem(AUTO_KEY, on ? '1' : '0');
}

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
    // Solo la instancia de la barra lateral (siempre montada) vuelve a
    // comprobar cada cierto tiempo; la de Ajustes comprueba al abrirse.
    if (!compact) return;
    const id = window.setInterval(check, CHECK_EVERY_MS);
    return () => window.clearInterval(id);
  }, [check, compact]);

  const update = useCallback(async () => {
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
  }, []);

  const behind = status?.behind ?? 0;

  // Actualización automática: aviso con un minuto de margen, sin cortar una
  // respuesta en curso y sin tocar un repo con cambios locales.
  const isStreaming = useAppStore((s) => s.streamState.isStreaming);
  const pendingRef = useRef<{ timer?: number; toastId?: string | number; latest?: string }>({});
  useEffect(() => {
    if (!compact || started || !isAutoUpdateOn()) return;
    const latest = status?.latest;
    const eligible =
      !!status?.available && behind > 0 && !status.dirty && !(status.ahead ?? 0) && !!latest;
    const pending = pendingRef.current;
    if (!eligible || sessionStorage.getItem(SNOOZE_KEY) === latest) return;
    if (isStreaming) {
      // Se reprograma cuando termine la respuesta (este efecto vuelve a correr).
      if (pending.timer) window.clearTimeout(pending.timer);
      if (pending.toastId !== undefined) toast.dismiss(pending.toastId);
      pendingRef.current = {};
      return;
    }
    if (pending.latest === latest && pending.timer) return;
    const n = behind;
    const toastId = toast(`Artemisa se actualizará en 1 minuto (${n} cambio${n === 1 ? '' : 's'} nuevo${n === 1 ? '' : 's'}).`, {
      description: 'Se cerrará, se recompilará y volverá a abrirse sola.',
      duration: COUNTDOWN_MS,
      action: { label: 'Ahora', onClick: () => void update() },
      cancel: {
        label: 'Posponer',
        onClick: () => {
          sessionStorage.setItem(SNOOZE_KEY, latest!);
          window.clearTimeout(pendingRef.current.timer);
          pendingRef.current = {};
        },
      },
    });
    const timer = window.setTimeout(() => {
      if (!useAppStore.getState().streamState.isStreaming) void update();
    }, COUNTDOWN_MS);
    pendingRef.current = { timer, toastId, latest };
  }, [compact, started, status, behind, isStreaming, update]);

  useEffect(
    () => () => {
      if (pendingRef.current.timer) window.clearTimeout(pendingRef.current.timer);
    },
    [],
  );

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
      <AutoUpdateToggle />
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

function AutoUpdateToggle() {
  const [on, setOn] = useState(isAutoUpdateOn);
  return (
    <label className="mb-3 flex items-start gap-2 text-xs cursor-pointer">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          setOn(e.target.checked);
          setAutoUpdateOn(e.target.checked);
        }}
        className="mt-0.5"
      />
      <span>
        Actualizar automáticamente: comprueba al abrir y cada 30 minutos, avisa un minuto antes
        (con opción de posponer) y nunca interrumpe una respuesta en curso.
      </span>
    </label>
  );
}
