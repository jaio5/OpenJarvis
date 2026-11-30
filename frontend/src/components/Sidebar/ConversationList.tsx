import { useEffect, useRef, useState } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useAppStore } from '../../lib/store';
import { ChatMenu } from '../Chat/ChatMenu';
import { searchMessages, splitHighlight } from '../../lib/conversation-search';
import type { MessageSearchHit } from '../../lib/conversations-api';

interface Props {
  searchQuery: string;
}

function formatRelativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

/** Fork de Javi: título editable en el sitio (doble clic o «Renombrar»). */
function RenameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (title: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (title: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(title);
  };
  return (
    <input
      ref={ref}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(value);
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={() => finish(value)}
      onClick={(e) => e.stopPropagation()}
      aria-label="Nuevo nombre del chat"
      maxLength={200}
      className="w-full text-sm rounded px-1 -mx-1 outline-none"
      style={{
        background: 'var(--color-input-bg)',
        border: '1px solid var(--color-accent)',
        color: 'var(--color-text)',
      }}
    />
  );
}

/** Fork de Javi: resultados de la búsqueda dentro de los mensajes. */
function MessageResults({ query }: { query: string }) {
  const navigate = useNavigate();
  const conversations = useAppStore((s) => s.conversations);
  const openConversationAt = useAppStore((s) => s.openConversationAt);
  const [hits, setHits] = useState<MessageSearchHit[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      void searchMessages(useAppStore.getState().conversations, q).then(({ hits }) => {
        if (cancelled) return;
        setHits(hits);
        setLoading(false);
      });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query]);

  if (query.trim().length < 2) return null;
  return (
    <div className="mt-2">
      <div
        className="flex items-center gap-1.5 px-3 py-1 text-[11px] uppercase tracking-wide"
        style={{ color: 'var(--color-text-tertiary)' }}
      >
        En los mensajes
        {loading && <Loader2 size={11} className="animate-spin" />}
      </div>
      {hits && hits.length === 0 && !loading && (
        <div className="px-3 py-2 text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
          Ningún mensaje coincide
        </div>
      )}
      {hits?.map((h) => {
        const title =
          conversations.find((c) => c.id === h.conversationId)?.title ?? h.conversationTitle;
        return (
          <button
            key={`${h.conversationId}/${h.messageId}`}
            type="button"
            onClick={() => {
              openConversationAt(h.conversationId, h.messageId);
              navigate('/');
            }}
            className="w-full text-left px-3 py-2 rounded-lg cursor-pointer transition-colors"
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <div className="text-xs truncate" style={{ color: 'var(--color-text-secondary)', fontWeight: 500 }}>
              {title}
            </div>
            <div
              className="text-[11px] mt-0.5 leading-snug line-clamp-2"
              style={{ color: 'var(--color-text-tertiary)', wordBreak: 'break-word' }}
            >
              <span>{h.role === 'user' ? 'Tú: ' : 'Artemisa: '}</span>
              {splitHighlight(h.snippet).map((part, i) =>
                part.hit ? (
                  <mark
                    key={i}
                    style={{
                      background: 'var(--color-accent-subtle)',
                      color: 'var(--color-accent)',
                      borderRadius: 2,
                    }}
                  >
                    {part.text}
                  </mark>
                ) : (
                  <span key={i}>{part.text}</span>
                ),
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function ConversationList({ searchQuery }: Props) {
  const navigate = useNavigate();
  const conversations = useAppStore((s) => s.conversations);
  const activeId = useAppStore((s) => s.activeId);
  const streamingConversationId = useAppStore((s) =>
    s.streamState.isStreaming ? s.streamState.conversationId : null,
  );
  const selectConversation = useAppStore((s) => s.selectConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Fork de Javi: etiqueta con el proyecto del chat.
  const projects = useAppStore((s) => s.projects);
  const projectName = (id?: string) => (id ? projects.find((p) => p.id === id)?.name : undefined);

  const filtered = searchQuery
    ? conversations.filter((c) =>
        c.title.toLowerCase().includes(searchQuery.toLowerCase()),
      )
    : conversations;

  if (filtered.length === 0 && !searchQuery) {
    return (
      <div className="px-3 py-8 text-center text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
        No conversations yet
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5 py-1">
      {searchQuery && (
        <div
          className="px-3 py-1 text-[11px] uppercase tracking-wide"
          style={{ color: 'var(--color-text-tertiary)' }}
        >
          En los títulos
        </div>
      )}
      {searchQuery && filtered.length === 0 && (
        <div className="px-3 py-2 text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
          Ningún título coincide
        </div>
      )}
      {filtered.map((conv) => {
        const isActive = conv.id === activeId;
        const isStreaming = conv.id === streamingConversationId;
        const isRenaming = renamingId === conv.id;
        return (
          <div
            key={conv.id}
            className="group flex items-center rounded-lg cursor-pointer transition-colors"
            style={{
              background: isActive ? 'var(--color-bg-tertiary)' : 'transparent',
            }}
            onMouseEnter={(e) => {
              if (!isActive) e.currentTarget.style.background = 'var(--color-bg-secondary)';
            }}
            onMouseLeave={(e) => {
              if (!isActive) e.currentTarget.style.background = 'transparent';
            }}
          >
            {isRenaming ? (
              <div className="flex-1 px-3 py-2 min-w-0">
                <RenameInput
                  initial={conv.title}
                  onDone={(title) => {
                    setRenamingId(null);
                    if (title !== null) renameConversation(conv.id, title);
                  }}
                />
              </div>
            ) : (
            <button
              onClick={() => {
                selectConversation(conv.id);
                navigate('/');
              }}
              onDoubleClick={() => setRenamingId(conv.id)}
              className="flex-1 text-left px-3 py-2 min-w-0 cursor-pointer"
              title="Doble clic para renombrar"
            >
                <div
                  className="text-sm truncate"
                  style={{
                    color: isActive ? 'var(--color-text)' : 'var(--color-text-secondary)',
                    fontWeight: isActive ? 500 : 400,
                  }}
                >
                  {conv.title}
                </div>
              <div
                className="text-[11px] mt-0.5 flex items-center gap-1.5 min-w-0"
                style={{ color: 'var(--color-text-tertiary)' }}
              >
                <span className="shrink-0">{formatRelativeTime(conv.updatedAt)}</span>
                {conv.projectId && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 rounded truncate"
                    style={{ background: 'var(--color-accent-subtle)', color: 'var(--color-accent)' }}
                    title="Chat de proyecto"
                  >
                    <FolderOpen size={10} className="shrink-0" />
                    <span className="truncate">{projectName(conv.projectId) ?? 'Proyecto'}</span>
                  </span>
                )}
              </div>
            </button>
            )}
            {/* Fork de Javi: menú con renombrar, exportar y borrar */}
            <div className="mr-1">
              <ChatMenu
                conversation={conv}
                onRename={() => setRenamingId(conv.id)}
                onDelete={() => deleteConversation(conv.id)}
                deleteDisabled={isStreaming}
                buttonClassName="opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
              />
            </div>
          </div>
        );
      })}
      {searchQuery && <MessageResults query={searchQuery} />}
    </div>
  );
}
