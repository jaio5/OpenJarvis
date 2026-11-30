/**
 * Fork de Javi: sección «Proyectos» de la barra lateral.
 */
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ChevronDown, ChevronRight, FolderOpen, Plus } from 'lucide-react';
import { useAppStore } from '../../lib/store';
import { createProject } from '../../lib/projects-api';

export function ProjectList() {
  const navigate = useNavigate();
  const location = useLocation();
  const projects = useAppStore((s) => s.projects);
  const refreshProjects = useAppStore((s) => s.refreshProjects);
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    refreshProjects();
  }, [refreshProjects]);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setCreating(false);
      return;
    }
    try {
      const project = await createProject(trimmed);
      setName('');
      setCreating(false);
      setError(null);
      await refreshProjects();
      navigate(`/projects/${project.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo crear el proyecto');
    }
  };

  return (
    <div className="px-2 mb-1">
      <div className="flex items-center justify-between px-1">
        <button
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1 px-1 py-1 text-[11px] uppercase tracking-wider cursor-pointer"
          style={{ color: 'var(--color-text-tertiary)' }}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          Proyectos
        </button>
        <button
          onClick={() => {
            setOpen(true);
            setCreating(true);
          }}
          className="p-1 rounded transition-colors cursor-pointer"
          style={{ color: 'var(--color-text-tertiary)' }}
          onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-tertiary)')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          title="Nuevo proyecto"
          aria-label="Nuevo proyecto"
        >
          <Plus size={14} />
        </button>
      </div>

      {open && (
        <div className="flex flex-col gap-0.5 max-h-48 overflow-y-auto">
          {creating && (
            <div className="px-1 py-1">
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submit();
                  if (e.key === 'Escape') {
                    setCreating(false);
                    setName('');
                  }
                }}
                onBlur={() => {
                  if (!name.trim()) setCreating(false);
                }}
                placeholder="Nombre del proyecto"
                className="w-full px-2 py-1 rounded text-sm outline-none"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text)',
                }}
              />
              {error && (
                <div className="text-[11px] mt-1" style={{ color: 'var(--color-error)' }}>
                  {error}
                </div>
              )}
            </div>
          )}
          {projects.map((p) => {
            const isActive = location.pathname === `/projects/${p.id}`;
            return (
              <button
                key={p.id}
                onClick={() => navigate(`/projects/${p.id}`)}
                className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm text-left cursor-pointer transition-colors"
                style={{
                  background: isActive ? 'var(--color-bg-tertiary)' : 'transparent',
                  color: isActive ? 'var(--color-text)' : 'var(--color-text-secondary)',
                }}
                onMouseEnter={(e) => {
                  if (!isActive) e.currentTarget.style.background = 'var(--color-bg-secondary)';
                }}
                onMouseLeave={(e) => {
                  if (!isActive) e.currentTarget.style.background = 'transparent';
                }}
              >
                <FolderOpen size={14} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
                <span className="truncate">{p.name}</span>
              </button>
            );
          })}
          {!creating && projects.length === 0 && (
            <div className="px-3 py-1 text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
              Sin proyectos todavía
            </div>
          )}
        </div>
      )}
    </div>
  );
}
