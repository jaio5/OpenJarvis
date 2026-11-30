/**
 * Fork de Javi: menú de un chat (⋯). Exportar a Markdown y, si se pasan,
 * renombrar y borrar. Lo usan la barra del chat y la lista de la izquierda.
 */
import { useEffect, useRef, useState } from 'react';
import { Download, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { Conversation } from '../../types';
import { downloadConversationMarkdown } from '../../lib/conversation-export';
import { useAppStore } from '../../lib/store';

interface Props {
  conversation: Conversation;
  onRename?: () => void;
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** Clases extra del botón (p. ej. para mostrarlo solo al pasar el ratón). */
  buttonClassName?: string;
}

export function ChatMenu({ conversation, onRename, onDelete, deleteDisabled, buttonClassName = '' }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const exportMarkdown = () => {
    setOpen(false);
    // La lista en memoria puede ir un paso por detrás: se coge la última versión.
    useAppStore.getState().loadConversations();
    const fresh =
      useAppStore.getState().conversations.find((c) => c.id === conversation.id) ?? conversation;
    downloadConversationMarkdown(fresh);
  };

  const item =
    'flex items-center gap-2 w-full px-3 py-1.5 text-xs text-left cursor-pointer disabled:opacity-40 disabled:cursor-default';

  return (
    <div ref={rootRef} className="relative" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`p-1.5 rounded-md cursor-pointer ${buttonClassName}`}
        style={{ color: 'var(--color-text-tertiary)' }}
        title="Opciones del chat"
        aria-label="Opciones del chat"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1 z-40 min-w-[180px] py-1 rounded-lg"
          style={{
            background: 'var(--color-bg)',
            border: '1px solid var(--color-border)',
            boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.25))',
            color: 'var(--color-text-secondary)',
          }}
        >
          {onRename && (
            <button
              type="button"
              role="menuitem"
              className={item}
              onClick={() => {
                setOpen(false);
                onRename();
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <Pencil size={13} />
              Renombrar
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={exportMarkdown}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <Download size={13} />
            Exportar a Markdown
          </button>
          {onDelete && (
            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={deleteDisabled}
              onClick={() => {
                setOpen(false);
                onDelete();
              }}
              style={{ color: 'var(--color-error)' }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              title={deleteDisabled ? 'Para la respuesta antes de borrar este chat' : undefined}
            >
              <Trash2 size={13} />
              Borrar
            </button>
          )}
        </div>
      )}
    </div>
  );
}
