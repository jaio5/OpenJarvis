/**
 * Fork de Javi: panel lateral de artefactos (como los Artifacts de Claude).
 *
 * Se abre a la derecha del chat al pulsar una tarjeta de artefacto. Tiene
 * pestañas «Vista previa» y «Código», selector de versión y botones para
 * copiar, descargar y cerrar. Se redimensiona arrastrando el borde izquierdo y
 * recuerda el ancho en localStorage.
 *
 * Seguridad: HTML, SVG y mermaid se pintan dentro de un iframe con
 * `sandbox="allow-scripts"` y SIN `allow-same-origin`, así que el contenido
 * generado por el modelo no puede tocar la app, sus cookies ni su almacenamiento.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { Check, Copy, Download, X, LoaderCircle } from 'lucide-react';
import {
  artifactCodeLanguage,
  artifactFileName,
  artifactTypeLabel,
  fenceCode,
  svgDocument,
  withSandboxCsp,
  type ArtifactVersion,
} from '../../lib/artifacts';
import {
  clampPanelWidth,
  loadPanelWidth,
  savePanelWidth,
  useArtifactStore,
  PANEL_MIN_WIDTH,
} from '../../lib/artifact-store';
import { useArtifactIndex } from '../../lib/artifact-index';
import { ArtifactIcon } from './ArtifactCard';

const MARKDOWN_REHYPE: any[] = [[rehypeHighlight, { detect: false }]];
const CODE_REHYPE: any[] = [[rehypeHighlight, { detect: false }]];

function IframePreview({ doc, title }: { doc: string; title: string }) {
  return (
    <iframe
      title={title}
      // NUNCA añadir allow-same-origin: el contenido viene del modelo.
      sandbox="allow-scripts"
      srcDoc={withSandboxCsp(doc)}
      className="w-full h-full block"
      style={{ border: 'none', background: '#ffffff' }}
    />
  );
}

let mermaidSeq = 0;

function MermaidPreview({ code, title }: { code: string; title: string }) {
  const [state, setState] = useState<{ svg?: string; error?: string }>({});

  useEffect(() => {
    let cancelled = false;
    setState({});
    // Mermaid pesa: se carga solo la primera vez que hace falta.
    import('mermaid')
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' });
        const { svg } = await mermaid.render(`artemisa-mermaid-${++mermaidSeq}`, code);
        if (!cancelled) setState({ svg });
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ error: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (state.error) {
    return (
      <div className="p-4 text-sm" style={{ color: 'var(--color-error)' }}>
        <p className="mb-2 font-medium">No se ha podido dibujar el diagrama.</p>
        <pre className="text-xs whitespace-pre-wrap" style={{ color: 'var(--color-text-secondary)' }}>
          {state.error}
        </pre>
      </div>
    );
  }
  if (!state.svg) return <PanelNotice text="Dibujando el diagrama…" busy />;
  // El SVG resultante también va al iframe aislado, no al DOM de la app.
  return <IframePreview doc={svgDocument(state.svg)} title={title} />;
}

function PanelNotice({ text, busy = false }: { text: string; busy?: boolean }) {
  return (
    <div
      className="flex items-center justify-center gap-2 h-full text-sm"
      style={{ color: 'var(--color-text-tertiary)' }}
    >
      {busy && <LoaderCircle size={14} className="motion-safe:animate-spin" />}
      {text}
    </div>
  );
}

function CodeView({ artifact }: { artifact: ArtifactVersion }) {
  const markdown = useMemo(
    () => fenceCode(artifact.content, artifactCodeLanguage(artifact)),
    [artifact],
  );
  return (
    <div className="code-block-wrapper h-full" dir="ltr">
      <ReactMarkdown
        rehypePlugins={CODE_REHYPE}
        components={{
          pre: ({ node: _node, ...props }: any) => (
            <pre {...props} style={{ margin: 0, minHeight: '100%' }} />
          ),
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

function Preview({ artifact }: { artifact: ArtifactVersion }) {
  if (!artifact.content.trim()) return <PanelNotice text="Generando…" busy={artifact.streaming} />;
  switch (artifact.type) {
    case 'html':
      return <IframePreview doc={artifact.content} title={artifact.title} />;
    case 'svg':
      return <IframePreview doc={svgDocument(artifact.content)} title={artifact.title} />;
    case 'mermaid':
      return <MermaidPreview code={artifact.content} title={artifact.title} />;
    case 'markdown':
      return (
        <div className="prose max-w-none px-6 py-5">
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={MARKDOWN_REHYPE}>
            {artifact.content}
          </ReactMarkdown>
        </div>
      );
    default:
      return <CodeView artifact={artifact} />;
  }
}

function downloadArtifact(artifact: ArtifactVersion) {
  const mime: Record<string, string> = {
    html: 'text/html',
    svg: 'image/svg+xml',
    markdown: 'text/markdown',
  };
  const blob = new Blob([artifact.content], { type: `${mime[artifact.type] ?? 'text/plain'};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = artifactFileName(artifact);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function HeaderButton({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className="p-1.5 rounded-md transition-colors cursor-pointer hover:bg-[var(--color-bg-tertiary)]"
      style={{ color: 'var(--color-text-secondary)' }}
    >
      {children}
    </button>
  );
}

export function ArtifactPanel() {
  const openId = useArtifactStore((s) => s.openId);
  const pinnedVersion = useArtifactStore((s) => s.version);
  const tab = useArtifactStore((s) => s.tab);
  const setTab = useArtifactStore((s) => s.setTab);
  const setVersion = useArtifactStore((s) => s.setVersion);
  const close = useArtifactStore((s) => s.close);
  const index = useArtifactIndex();

  const [width, setWidth] = useState(loadPanelWidth);
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  // Si la ventana encoge, el panel no puede dejar al chat sin sitio.
  useEffect(() => {
    const onResize = () => setWidth((w) => clampPanelWidth(w));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    // Con la captura del puntero el arrastre sigue aunque el ratón pase por encima del iframe.
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: widthRef.current };
    setDragging(true);
  }, []);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setWidth(clampPanelWidth(drag.current.startWidth + (drag.current.startX - e.clientX)));
  }, []);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    e.currentTarget.releasePointerCapture(e.pointerId);
    savePanelWidth(widthRef.current);
  }, []);

  const onHandleKey = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 80 : 24;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = widthRef.current + step;
    else if (e.key === 'ArrowRight') next = widthRef.current - step;
    if (next === null) return;
    e.preventDefault();
    next = clampPanelWidth(next);
    setWidth(next);
    savePanelWidth(next);
  }, []);

  const versions = openId ? index.byId.get(openId) : undefined;
  const latest = versions?.[versions.length - 1];
  const artifact =
    (pinnedVersion !== null ? versions?.[pinnedVersion - 1] : undefined) ?? latest;

  if (!artifact || !versions) return null;

  // Mientras se escribe, la vista previa se recargaría a cada fragmento: se muestra el código.
  const effectiveTab = artifact.streaming ? 'code' : tab;
  const hasPreview = artifact.type !== 'code';

  const handleCopy = () => {
    void navigator.clipboard.writeText(artifact.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const tabButton = (value: 'preview' | 'code', label: string, disabled = false) => {
    const active = effectiveTab === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active}
        disabled={disabled}
        onClick={() => setTab(value)}
        title={disabled ? 'Disponible cuando termine de generarse' : undefined}
        className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
        style={{
          background: active ? 'var(--color-bg-tertiary)' : 'transparent',
          color: active ? 'var(--color-text)' : 'var(--color-text-secondary)',
        }}
      >
        {label}
      </button>
    );
  };

  return (
    <aside
      className="relative flex flex-col h-full shrink-0"
      style={{
        width,
        minWidth: PANEL_MIN_WIDTH,
        background: 'var(--color-bg)',
        borderLeft: '1px solid var(--color-border)',
      }}
      aria-label={`Artefacto: ${artifact.title}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      {/* Borde para redimensionar */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Redimensionar el panel de artefactos"
        aria-valuenow={width}
        aria-valuemin={PANEL_MIN_WIDTH}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onHandleKey}
        className="absolute top-0 bottom-0 -left-1 w-2 z-10 cursor-col-resize outline-none focus-visible:bg-[var(--color-accent-glow)] hover:bg-[var(--color-accent-glow)]"
        style={{ background: dragging ? 'var(--color-accent-glow)' : undefined, touchAction: 'none' }}
      />

      {/* Cabecera */}
      <div
        className="flex items-center gap-2 px-3 py-2 shrink-0"
        style={{ borderBottom: '1px solid var(--color-border)' }}
      >
        <ArtifactIcon type={artifact.type} size={16} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium truncate" style={{ color: 'var(--color-text)' }} title={artifact.title}>
            {artifact.title}
          </div>
          <div className="text-[11px] truncate" style={{ color: 'var(--color-text-tertiary)' }}>
            {artifact.streaming ? 'Generando…' : artifactTypeLabel(artifact)}
          </div>
        </div>
        {versions.length > 1 && (
          <select
            aria-label="Versión"
            value={pinnedVersion ?? 0}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVersion(v === 0 ? null : v);
            }}
            className="text-xs rounded-md px-1.5 py-1 cursor-pointer"
            style={{
              background: 'var(--color-bg-secondary)',
              color: 'var(--color-text-secondary)',
              border: '1px solid var(--color-border)',
            }}
          >
            <option value={0}>Última (v{versions.length})</option>
            {versions.map((v) => (
              <option key={v.version} value={v.version}>
                v{v.version}
              </option>
            ))}
          </select>
        )}
        <HeaderButton onClick={handleCopy} title={copied ? 'Copiado' : 'Copiar'}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </HeaderButton>
        <HeaderButton onClick={() => downloadArtifact(artifact)} title={`Descargar ${artifactFileName(artifact)}`}>
          <Download size={15} />
        </HeaderButton>
        <HeaderButton onClick={close} title="Cerrar">
          <X size={15} />
        </HeaderButton>
      </div>

      {/* Pestañas */}
      {hasPreview && (
        <div
          role="tablist"
          className="flex items-center gap-1 px-3 py-1.5 shrink-0"
          style={{ borderBottom: '1px solid var(--color-border)' }}
        >
          {tabButton('preview', 'Vista previa', artifact.streaming)}
          {tabButton('code', 'Código')}
        </div>
      )}

      {/* Contenido */}
      <div className="flex-1 min-h-0 overflow-auto" style={{ pointerEvents: dragging ? 'none' : undefined }}>
        {effectiveTab === 'preview' && hasPreview ? (
          <Preview artifact={artifact} />
        ) : artifact.content ? (
          <CodeView artifact={artifact} />
        ) : (
          <PanelNotice text="Generando…" busy />
        )}
      </div>
    </aside>
  );
}
