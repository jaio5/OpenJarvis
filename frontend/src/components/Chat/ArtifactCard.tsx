/**
 * Fork de Javi: tarjeta que sustituye a un artefacto dentro de la burbuja del
 * asistente. Al pulsarla se abre el panel lateral con esa versión.
 */
import { ChevronRight, Code, FileText, Globe, Image, LoaderCircle, Workflow } from 'lucide-react';
import { artifactTypeLabel, type Artifact, type ArtifactType } from '../../lib/artifacts';
import { useArtifactStore } from '../../lib/artifact-store';

const ICONS: Record<ArtifactType, typeof Code> = {
  html: Globe,
  svg: Image,
  mermaid: Workflow,
  markdown: FileText,
  code: Code,
};

export function ArtifactIcon({ type, size = 16 }: { type: ArtifactType; size?: number }) {
  const Icon = ICONS[type] ?? Code;
  return <Icon size={size} className="shrink-0" style={{ color: 'var(--color-accent)' }} />;
}

interface Props {
  artifact: Artifact;
  /** Número de versión (1, 2…); solo se muestra si hay más de una. */
  version?: number;
  totalVersions?: number;
}

export function ArtifactCard({ artifact, version = 1, totalVersions = 1 }: Props) {
  const isOpen = useArtifactStore(
    (s) => s.openId === artifact.id && (s.version === version || (s.version === null && version === totalVersions)),
  );
  const open = useArtifactStore((s) => s.open);

  const handleClick = () => {
    // La última versión (o la que se está escribiendo) sigue a las nuevas; una anterior queda fijada.
    open(artifact.id, artifact.streaming || version === totalVersions ? null : version);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={`Abrir artefacto ${artifact.title}`}
      className="not-prose group/card flex items-center gap-3 w-full max-w-md my-3 px-3 py-2.5 rounded-lg text-left cursor-pointer transition-colors hover:bg-[var(--color-bg-secondary)]"
      style={{
        border: `1px solid ${isOpen ? 'var(--color-accent)' : 'var(--color-border)'}`,
        background: isOpen ? 'var(--color-accent-subtle)' : undefined,
      }}
    >
      <div
        className="flex items-center justify-center w-9 h-9 rounded-md shrink-0"
        style={{ background: 'var(--color-bg-tertiary)' }}
      >
        {artifact.streaming ? (
          <LoaderCircle size={16} className="motion-safe:animate-spin" style={{ color: 'var(--color-accent)' }} />
        ) : (
          <ArtifactIcon type={artifact.type} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium truncate" style={{ color: 'var(--color-text)' }}>
          {artifact.title}
        </div>
        <div className="text-xs truncate" style={{ color: 'var(--color-text-tertiary)' }}>
          {artifact.streaming ? 'Generando…' : artifactTypeLabel(artifact)}
          {totalVersions > 1 && ` · v${version}`}
        </div>
      </div>
      <ChevronRight
        size={14}
        className="shrink-0 opacity-50 group-hover/card:opacity-100 transition-opacity"
        style={{ color: 'var(--color-text-tertiary)' }}
      />
    </button>
  );
}
