import { useState, useMemo, useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import { Copy, Check, Brain, ChevronLeft, ChevronRight, FileText, Pencil, RefreshCw } from 'lucide-react';
import { AudioPlayer } from './AudioPlayer';
import { ToolCallCard } from './ToolCallCard';
import { ResearchTimeline } from './ResearchTimeline';
import { rehypeCitations } from '../../lib/rehype-citations';
import { XRayFooter } from './XRayFooter';
import { SpeakMessageButton } from './SpeakMessageButton';
import type { ChatMessage } from '../../types';
import { splitThink } from '../../lib/message-text';
import {
  mightContainArtifact,
  parseArtifacts,
  textWithoutArtifacts,
  type ArtifactIndex,
} from '../../lib/artifacts';
import { ArtifactCard } from './ArtifactCard';

interface Props {
  message: ChatMessage;
  isLive?: boolean;
  /** Fork de Javi: versiones de los artefactos de la conversación (para la etiqueta «v2»). */
  artifactIndex?: ArtifactIndex;
  /** Fork de Javi: versiones de este turno (selector ← 1/2 →). */
  branch?: BranchControl;
  /** Fork de Javi: editar un mensaje del usuario (crea una rama nueva). */
  onEdit?: (content: string) => void;
  /** Fork de Javi: regenerar esta respuesta (otra versión). */
  onRegenerate?: () => void;
  /** Mientras se genera en este chat no se puede editar, regenerar ni cambiar de rama. */
  actionsDisabled?: boolean;
}

export interface BranchControl {
  index: number;
  total: number;
  onSelect: (index: number) => void;
}

/** Fork de Javi: selector de versiones de un turno, como en Claude. */
function BranchSelector({ branch, disabled }: { branch?: BranchControl; disabled?: boolean }) {
  if (!branch || branch.total < 2) return null;
  const { index, total, onSelect } = branch;
  const btn = 'p-0.5 rounded cursor-pointer disabled:opacity-30 disabled:cursor-default';
  return (
    <div
      className="inline-flex items-center gap-0.5 text-xs tabular-nums select-none"
      style={{ color: 'var(--color-text-tertiary)' }}
      role="group"
      aria-label="Versiones de este mensaje"
    >
      <button
        type="button"
        className={btn}
        disabled={disabled || index === 0}
        onClick={() => onSelect(index - 1)}
        title="Versión anterior"
        aria-label="Versión anterior"
      >
        <ChevronLeft size={14} />
      </button>
      <span aria-live="polite">
        {index + 1}/{total}
      </span>
      <button
        type="button"
        className={btn}
        disabled={disabled || index === total - 1}
        onClick={() => onSelect(index + 1)}
        title="Versión siguiente"
        aria-label="Versión siguiente"
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

/** Fork de Javi: caja para editar un mensaje del usuario. */
function EditBox({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 320) + 'px';
  }, [text]);
  const canSave = text.trim().length > 0 && text.trim() !== initial.trim();
  return (
    <div
      className="w-full max-w-[85%] rounded-xl p-2"
      style={{ background: 'var(--color-input-bg)', border: '1px solid var(--color-accent)' }}
    >
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
          if (e.key === 'Enter' && !e.shiftKey && canSave) {
            e.preventDefault();
            onSave(text);
          }
        }}
        rows={1}
        dir="auto"
        aria-label="Editar mensaje"
        className="w-full bg-transparent outline-none resize-none text-sm leading-relaxed px-2 py-1"
        style={{ color: 'var(--color-text)' }}
      />
      <div className="flex justify-end gap-2 mt-1">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1 rounded-lg text-xs cursor-pointer"
          style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
        >
          Cancelar
        </button>
        <button
          type="button"
          onClick={() => onSave(text)}
          disabled={!canSave}
          className="px-3 py-1 rounded-lg text-xs cursor-pointer disabled:opacity-40 disabled:cursor-default"
          style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}
        >
          Enviar
        </button>
      </div>
    </div>
  );
}

function getTextContent(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(getTextContent).join('');
  }
  if (node?.props?.children) {
    return getTextContent(node.props.children);
  }
  return '';
}

// Each block picks its own direction from its first strong character, so an
// Arabic paragraph next to English text renders right-to-left with its
// punctuation in place. Code blocks explicitly stay left-to-right.
const AUTO_DIR_TAGS = ['p', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'th', 'td'] as const;

const autoDirComponents = Object.fromEntries(
  AUTO_DIR_TAGS.map((Tag) => [
    Tag,
    ({ node: _node, ...props }: any) => <Tag dir="auto" {...props} />,
  ]),
);

function CodeBlockPre({ children, ...props }: any) {
  const [copied, setCopied] = useState(false);
  const codeElement = Array.isArray(children) ? children[0] : children;
  const className = codeElement?.props?.className || '';
  const match = /language-([\w-]+)/.exec(className);
  const lang = match ? match[1] : '';
  const code = getTextContent(codeElement?.props?.children).replace(/\n$/, '');

  const handleCopy = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      className="code-block-wrapper relative my-3"
      dir="ltr"
      style={{ borderRadius: 'var(--radius-md)', overflow: 'hidden' }}
    >
      <div
        className="flex items-center justify-between px-4 py-1.5 text-xs"
        style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-tertiary)' }}
      >
        <span className="font-mono">{lang || 'code'}</span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer"
          style={{ color: 'var(--color-text-tertiary)' }}
          onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--color-text-secondary)')}
          onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--color-text-tertiary)')}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre {...props} style={{ margin: 0, borderRadius: 0 }}>
        {children}
      </pre>
    </div>
  );
}

function CopyMessageButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      onClick={handleCopy}
      className="p-1 rounded opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
      style={{ color: 'var(--color-text-tertiary)' }}
      title="Copy message"
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

/** Fork de Javi: razonamiento del modelo, plegado salvo mientras piensa. */
function ReasoningBlock({ text, thinking }: { text: string; thinking: boolean }) {
  const [open, setOpen] = useState(thinking);
  useEffect(() => {
    if (thinking) setOpen(true);
  }, [thinking]);
  const words = text.split(/\s+/).filter(Boolean).length;
  return (
    <div className="mb-3 rounded-lg text-xs" style={{ border: '1px solid var(--color-border)' }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 w-full px-3 py-1.5 cursor-pointer text-left"
        style={{ color: 'var(--color-text-tertiary)' }}
        aria-expanded={open}
      >
        <ChevronRight size={12} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }} />
        <Brain size={12} className={thinking ? 'animate-pulse' : ''} />
        {thinking ? 'Pensando…' : `Razonamiento (${words} palabras)`}
      </button>
      {open && (
        <div
          className="px-3 pb-2 leading-relaxed max-h-80 overflow-y-auto"
          style={{ color: 'var(--color-text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

function UserAttachments({ message }: { message: ChatMessage }) {
  if (!message.attachments?.length) return null;
  return (
    <div className="flex flex-wrap justify-end gap-2 mb-1.5">
      {message.attachments.map((a, i) =>
        a.thumb ? (
          <img
            key={i}
            src={a.thumb}
            alt={a.name}
            title={a.name}
            className="h-20 max-w-[160px] rounded-lg object-cover"
            style={{ border: '1px solid var(--color-border)' }}
          />
        ) : (
          <div
            key={i}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs max-w-[220px]"
            style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}
            title={a.truncated ? `${a.name} (recortado)` : a.name}
          >
            <FileText size={12} className="shrink-0" />
            <span className="truncate">{a.name}</span>
          </div>
        ),
      )}
    </div>
  );
}

export function MessageBubble({
  message,
  isLive = false,
  artifactIndex,
  branch,
  onEdit,
  onRegenerate,
  actionsDisabled = false,
}: Props) {
  const isUser = message.role === 'user';
  const [editing, setEditing] = useState(false);

  const split = useMemo(() => splitThink(message.content), [message.content]);
  const cleanContent = split.answer;

  // Fork de Javi: artefactos. Se trocea la respuesta en texto y tarjetas; el
  // texto sin artefactos es lo que se copia y se lee en voz alta.
  const segments = useMemo(
    () =>
      !isUser && mightContainArtifact(cleanContent)
        ? parseArtifacts(cleanContent, { idPrefix: message.id })
        : null,
    [isUser, cleanContent, message.id],
  );
  const hasArtifacts = segments?.some((s) => s.kind === 'artifact') ?? false;
  const plainText = useMemo(
    () => (hasArtifacts && segments ? textWithoutArtifacts(segments) : cleanContent),
    [hasArtifacts, segments, cleanContent],
  );

  // Build a ref→source lookup once per render. Memoized so the rehype plugin
  // identity stays stable until the source list actually changes.
  const sourcesMap = useMemo(() => {
    const m = new Map<number, NonNullable<ChatMessage['researchSources']>[number]>();
    for (const s of message.researchSources ?? []) {
      if (typeof s.ref === 'number') m.set(s.ref, s);
    }
    return m;
  }, [message.researchSources]);

  const rehypePlugins = useMemo(() => {
    const base: any[] = [[rehypeHighlight, { detect: true }], rehypeKatex];
    if (sourcesMap.size > 0) base.push([rehypeCitations, { sources: sourcesMap }]);
    return base;
  }, [sourcesMap]);

  const renderMarkdown = (text: string, key?: string) => (
    <div className="prose max-w-none" key={key}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={rehypePlugins}
        components={{
          ...autoDirComponents,
          pre: CodeBlockPre,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );

  if (isUser) {
    if (editing && onEdit) {
      return (
        <div className="flex flex-col items-end mb-4">
          <UserAttachments message={message} />
          <EditBox
            initial={message.content}
            onCancel={() => setEditing(false)}
            onSave={(text) => {
              setEditing(false);
              onEdit(text);
            }}
          />
        </div>
      );
    }
    return (
      <div className="group flex flex-col items-end mb-4">
        <UserAttachments message={message} />
        <div
          dir="auto"
          className="max-w-[85%] px-4 py-2.5 text-sm leading-relaxed"
          style={{
            background: 'var(--color-user-bubble)',
            color: 'var(--color-user-bubble-text)',
            borderRadius: 'var(--radius-xl) var(--radius-xl) var(--radius-sm) var(--radius-xl)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {message.content}
        </div>
        {/* Fork de Javi: editar y versiones del turno */}
        <div className="flex items-center gap-1 mt-1 min-h-[22px]">
          {onEdit && !actionsDisabled && (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-xs opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
              style={{ color: 'var(--color-text-tertiary)' }}
              title="Editar el mensaje y volver a preguntar (crea una versión nueva)"
            >
              <Pencil size={12} />
              Editar
            </button>
          )}
          <BranchSelector branch={branch} disabled={actionsDisabled} />
        </div>
      </div>
    );
  }

  return (
    <div className="group mb-6">
      {/* Deep Research timeline (steps + status) */}
      {(message.isResearch || (message.researchTraces && message.researchTraces.length > 0)) && (
        <ResearchTimeline
          traces={message.researchTraces ?? []}
          isLive={isLive}
          hasContent={cleanContent.length > 0}
        />
      )}

      {/* Tool calls */}
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="mb-3 flex flex-col gap-2">
          {message.toolCalls.map((tc) => (
            <ToolCallCard key={tc.id} toolCall={tc} />
          ))}
        </div>
      )}

      {/* Audio player (e.g. morning digest) */}
      {message.audio?.url && <AudioPlayer src={message.audio.url} />}

      {/* Fork de Javi: razonamiento */}
      {split.reasoning && (
        <ReasoningBlock text={split.reasoning} thinking={isLive && split.thinking} />
      )}

      {/* Assistant message */}
      {cleanContent && !hasArtifacts && renderMarkdown(cleanContent)}

      {/* Fork de Javi: respuesta con artefactos (texto + tarjetas en orden) */}
      {hasArtifacts &&
        segments?.map((seg, i) => {
          if (seg.kind === 'text') return renderMarkdown(seg.text, `t${i}`);
          const ordinal = segments.slice(0, i).filter((s) => s.kind === 'artifact').length;
          const indexed = artifactIndex?.byMessage.get(message.id)?.[ordinal];
          const total = artifactIndex?.byId.get(seg.artifact.id)?.length ?? 1;
          return (
            <ArtifactCard
              key={`a${i}`}
              artifact={seg.artifact}
              version={indexed?.version ?? 1}
              totalVersions={Math.max(total, indexed?.version ?? 1)}
            />
          );
        })}

      {/* Footer: copy + read aloud + x-ray */}
      <div className="flex items-center gap-2 mt-1.5">
        <CopyMessageButton content={plainText} />
        {!isUser && !isLive && (
          <SpeakMessageButton messageId={message.id} content={plainText} />
        )}
        {/* Fork de Javi: regenerar y versiones de la respuesta */}
        {onRegenerate && !isLive && !actionsDisabled && (
          <button
            type="button"
            onClick={onRegenerate}
            className="p-1 rounded opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
            style={{ color: 'var(--color-text-tertiary)' }}
            title="Regenerar la respuesta"
            aria-label="Regenerar"
          >
            <RefreshCw size={14} />
          </button>
        )}
        <BranchSelector branch={branch} disabled={actionsDisabled || isLive} />
      </div>
      <XRayFooter
        usage={message.usage}
        telemetry={message.telemetry}
        isResearch={message.isResearch}
      />
    </div>
  );
}
